# Agent Note: web_fetch returns a page's main content

Status: implemented

## Problem

`web_fetch` converted the whole HTML document to markdown with turndown. On an ordinary article most of that text is navigation, sidebars, footers and link lists, and the text the model asked for is somewhere in the middle. Measured on a 2 MB encyclopedia article (2,079,185 characters of HTML), the whole-page conversion is 688,002 characters; the article itself is 249,333.

Two other facts made it worse. The fetch provider cut the decoded HTML at 100,000 characters before the tool saw it, so on a long page the conversion ran over the page's header and menus and never reached the content: in the review that motivated this change, an encyclopedia article and a repository README both came back without the sentence they were fetched for. And a program run by Code Mode did not receive the markdown at all: it received the seam's `WebFetchResult`, whose HTML body is the raw markup.

## Decision

An HTML body is turned into the markdown of its main content by [Defuddle](https://github.com/kepano/defuddle) 0.19.13 over a [linkedom](https://github.com/WebReflection/linkedom) 0.18.15 document. Defuddle also reports the title, author, publication date, site name and word count the page states, and those travel with the text. Both versions are pinned exactly: the extraction is the content of every page the model reads, and a new release must be a reviewed change, not a side effect of an install.

**Never worse than the whole page.** The whole-page turndown conversion stays in the package as the fallback. It is used when Defuddle throws, when Defuddle finds fewer than 40 words and the whole page is longer, and (through a second worker, see [the extraction worker](../architecture/2026-12-23-web-fetch-extraction-worker.md)) when the extraction runs out of time or memory. If that fails as well, the HTML is returned as received with a line saying so. Forty words separates a real article from what an error page, a login wall or a JavaScript shell extracts to; when the main content is that thin, the longer of the two texts wins, so a link index or a short notice is still returned whole.

**No network request.** Defuddle's Node entry calls `parseAsync()`. Reading `dist/defuddle.js` of 0.19.13: unless `useAsync` is `false`, `parseAsync()` first asks `findPreferredAsyncExtractor` for a site extractor and runs its `extractAsync()`, and after an empty synchronous parse it asks `findAsyncExtractor` for one. Five extractors implement `canExtractAsync` (YouTube, X oEmbed, Reddit, Bilibili, the C2 wiki), and every `this.fetch(...)` in the package sits in a method reachable only from `extractAsync()`; `BaseExtractor.fetch` is `options.fetch || globalThis.fetch`. `dist/fetch.js`, which uses `node:http`, is required only by the CLI. So three things are done, each sufficient alone: `useAsync: false`, a `fetch` option that rejects every call, and a worker whose `fetch`, `WebSocket`, `EventSource` and `XMLHttpRequest` globals are deleted before any parsing. A test runs a YouTube watch page through the extraction and counts zero requests, with a control showing that the same page makes Defuddle request `youtube.com` when its async mode is left on. The non-CLI `dist` has no `eval`, no `new Function` and no dynamic `import()`.

**Metadata is page-controlled text.** Each field is collapsed to one line and cut to 300 characters before it leaves the worker. A site name equal to the URL's host is dropped, because Defuddle fills an unstated site with the host and the result already shows the URL.

**The nesting guard is now a tokenizer pass.** The guard that keeps a deeply nested page away from the converters was a hand-written lexical scan. With the 100,000-character cut gone it reported the 2 MB article above as nested more than 512 levels deep (its real depth is 28) and passed it through unconverted: the scan indexed a lower-cased copy of the page with offsets from the original, and `İ` (U+0130) lower-cases to two code units, so every tag name after the first one was misread. The guard is now one streaming pass of htmlparser2 10.1.0, which linkedom already brings in, counting open elements and stopping at element 513. It applies HTML's own rules for void elements, implied end tags, comments and raw-text elements, costs 130 ms on the 2 MB article, and stops a 5 MB page of nothing but `<div>` after 7 ms.

## Alternatives considered

- **Keep converting the whole page and only lift the cut.** The model would receive 688,002 characters where 249,333 carry the article, in every part it reads. Rejected: the cost is paid in context on every long page.
- **Mozilla Readability.** The other widely used extractor. Not measured here: the review that asked for this change had already compared Defuddle against today's tool on fifteen pages, and Defuddle returns markdown and metadata in one call where Readability returns HTML that still needs converting. It remains the obvious replacement if Defuddle stops being maintained.
- **jsdom as the DOM.** Defuddle's README shows it next to linkedom. Rejected for weight and for what it can do: jsdom can load subresources and run scripts when configured to, while linkedom is a parser with a DOM API and no script execution or resource loading at all.
- **Let Defuddle's async extractors run.** They return a transcript for a video page and a thread for a post, which is more than the static page holds. Rejected: `web_fetch` is the one tool whose network behaviour is governed by the fetch provider's URL validation, private-address guard and redirect policy, and a library calling a third-party API from inside the extraction goes around all three.
- **A hosted extraction API.** Named in the seam note as a separate `web_extract` capability. Not this change: it sends every URL the model reads to a third party.
- **Trust the extraction at any length.** Rejected after reading what it returns for a page that is a list of links: a fragment. The 40-word floor costs one extra conversion on thin pages and nothing on articles.

## Consequences

- Three dependencies are added to `@neo/tool-web`: `defuddle` 0.19.13 (MIT), `linkedom` 0.18.15 (ISC) and `htmlparser2` 10.1.0 (MIT, already installed through linkedom). Both deployments need `pnpm install` before they run this code.
- Extraction can drop something that mattered: a comment thread, a sidebar table, a page whose content is its navigation. `format: raw` returns everything the server sent; the README lists this as a limitation.
- A page built by JavaScript still returns its shell. Rendering it needs a browser, which is a later step.
- Defuddle writes to `console.error` when its parse fails and returns an empty result instead of throwing. The worker's output streams are captured and discarded for that reason.
- The extraction takes about 0.3 seconds for a documentation page and 3.7 seconds for the 2 MB article, in addition to worker start-up. It no longer runs on the thread that serves other sessions.
