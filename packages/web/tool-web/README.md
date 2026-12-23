# @neo/tool-web

English | [中文](README.zh.md)

The model-facing web tool suite — `web_search` and `web_fetch` — over the [web capability seam](../web/README.md) (`ctx.web`). It owns model-facing concerns only: tool names, JSON schemas, snake_case argument names, prompt sections, the result-count bound, result formatting, turning a fetched HTML page into the markdown of its main content and a fetched PDF into its text, reading that text in parts, and the UI presentation projection — `presentCall`, `presentResult` (a `card: 'web'` result card discriminated by `kind: 'search' | 'fetch'`), and the `output.presentationMeta` that carries the structured search sources or the fetch summary the lossy render text cannot (see the [web-result-card Agent Note](../../../.agents/notes/implemented/feature/2026-07-30-web-result-card.md)). All web access goes through `ctx.web`; this package never imports a concrete provider. Neither tool exposes a model-facing timeout — each tool's cooperative tool-call budget is declared here via config (`fetchTimeoutMs`/`searchTimeoutMs`, attached as `ToolDefinition.timeoutMs`) and enforced by [`@neo/tool-call-timeout-policy`](../../guard/timeout-policy/README.md) (a `tools/execute` wrapper); each tool just forwards `exec.signal` to the seam.

Each tool is registered independently; a product that wants only one disables the other via config (`{ search: false }` / `{ fetch: false }`). Search guidance mentions `web_fetch` only when fetch is also config-enabled; a search-only composition instead tells the model to use returned snippets and cite their URLs.

## Tools

| Tool | Args | Behavior |
|---|---|---|
| `web_search` | `query` (string); optional `page` (integer, from 1), `time_range` (`day`, `week`, `month`, `year`), `language` (language code: `es`, `en-US`) | Discovery. Returns an optional answer plus source URLs. The three optional arguments go to the seam as `page`, `timeRange` and `language`, and the selected provider applies the ones its API has ([which provider applies what](../web/README.md#search-refinements)). `max_results` is **not** model-facing — the tool sets the bound (the `searchMaxResults` config, default 8) and passes it to the seam. |
| `web_fetch` | `url` (string); optional `start` (integer, from 0), `max_chars` (integer, 1 to 100000), `format` (`markdown`, `raw`) | Reads a specific URL, one part at a time. An HTML page comes back as the markdown of its main content with the title, author, date, site and word count the page states; `format: raw` returns its HTML as received. A PDF comes back as its text, each page under a `[Page n of N]` line, with its page count and the title and author the document states. JSON, plain text and the other text types come back unchanged. `format` changes nothing for a body that is not HTML. A non-2xx status is reported, not an error. The tool-call timeout is deployment policy (`@neo/tool-call-timeout-policy`), not a model argument. |

Both tools opt into concurrent scheduling because provider reads return content without mutating parent-agent state.

The canonical `web_search` value is the seam's `WebSearchResult`. The canonical `web_fetch` value is this package's `WebFetchOutput`: one part of the page's text plus where that part sits in the whole. A program run by Code Mode receives that value, and the text a direct call shows is built from the same value and nothing else, so both paths read the same extracted page.

## Reading a page

`web_fetch` turns a response into one full text, then returns a part of it.

**From body to text.** The seam returns the whole body, bounded only by the provider's byte caps (5 MB of text or HTML and 20 MB of PDF by default). A text body that is not HTML is its text unchanged. A PDF is read as [described below](#reading-a-pdf). An HTML body is handed to a worker thread, which extracts the main content with [Defuddle](https://github.com/kepano/defuddle) over a [linkedom](https://github.com/WebReflection/linkedom) document and converts it to markdown. The result is never worse than converting the whole page, which is what the tool did before:

| What happens in the worker | What the tool returns |
|---|---|
| Defuddle finds 40 words or more | The main content as markdown, with the page's metadata. `kind: markdown` |
| Defuddle finds fewer than 40 words, or throws | The whole page converted with [turndown](https://github.com/mixmark-io/turndown), when that is longer; otherwise what Defuddle found. `kind: markdown` |
| The worker runs out of its time budget or its memory limit, or dies | The whole page converted with turndown in a second worker, on half the time budget. `kind: markdown` |
| The second worker fails too, or the page nests elements more than 512 deep | The HTML as received, with a line saying it could not be converted. `kind: html` |

**Extraction makes no network request.** Defuddle has an async mode in which five of its site extractors (YouTube, X, Reddit, Bilibili, the C2 wiki) call a third-party API for a transcript or a thread. That mode is off (`useAsync: false`), the `fetch` option handed to Defuddle refuses every call, and the worker deletes `fetch`, `WebSocket`, `EventSource` and `XMLHttpRequest` from its globals before parsing. `tests/extract.spec.ts` shows that a YouTube watch page requests nothing here, and that the same page makes Defuddle request `youtube.com` when its async mode is left on.

**A second reading through a browser.** When the deployment names a fallback fetch provider (`fetchFallbackProvider` of [`@neo/web`](../web/README.md#fetch-fallback); none by default), a page is read once more through it when all of this holds: the call asked for `markdown`; the body is HTML and was converted; the status is 2xx, or 401, 403, 429 or 503; the converted text has fewer than 40 words (a character of a script written without spaces, such as Chinese, Japanese or Korean, counts as one word); and the HTML has a `<script>` element. That is the page built by JavaScript and the page a site answers a program with. The URL asked for is the one the first reading ended on. The second HTML goes through the same extraction, and it replaces the first reading only when it is a 2xx HTML page that converts to 40 words or more, or, when the first reading was itself a 2xx page, to more text than the first. A refusal (401, 403, 429, 503) is therefore replaced only by a page with readable text, not by a few words of whatever the browser was shown instead. In every other case (no fallback named, the provider unavailable or failing, a refusal page again, not enough time left) the result is the first reading, as if there were no fallback; a failure is logged as a warning and never becomes the tool's error. The wait for the fallback provider ends at its deadline even when the provider does not stop. A `raw` request, a non-HTML body, a page with readable text and a short page without a script are never read twice, and no call asks the fallback more than once.

The second reading is paid from what the first left of `fetchTimeoutMs`. One second is kept to return, `fetchExtractTimeoutMs` is promised to the extraction of the second page, and the fallback provider gets the rest; when the rest is under 2 seconds the second reading is not started. With the defaults (30 s and 15 s) and a first reading of 1 to 2 seconds, the provider has 12 to 13 seconds, of which [`@neo/web-fetch-browser`](../web-fetch-browser/README.md) uses at most its own 10. With `fetchExtractTimeoutMs` at or above `fetchTimeoutMs` less 3 seconds there is never a second reading.

**In parts.** The text is cut in characters (UTF-16 code units, the unit of JavaScript's `String.prototype.slice`). `start` is where the part begins (default 0) and `max_chars` how long it may be. Without `max_chars` a part is 30,000 characters and also at most 43,000 UTF-8 bytes, so a default result, with a URL of 2,048 characters and the longest metadata it can carry, stays below the 50,000-byte threshold at which [`@neo/spill-policy`](../../spill/spill-policy/README.md) moves a result into a file, in any script. An explicit `max_chars` is honored in characters up to 100,000, and a part that large does spill under the base bundle. A part never ends or begins inside a surrogate pair. Each result carries `totalChars` and, when the text goes on, `next`: the `start` of the following part.

**One fetch per page.** The documents read through one tool registration are remembered for 10 minutes (at most 8 documents and 4,000,000 characters across all sessions, oldest dropped first), keyed by the session that read them, the URL as the model wrote it and the format. One registration serves every session, and a session is never handed a document another one read: the same URL is a new fetch for it. A call with `start` above 0 reads from the remembered document, so a page read in eight parts is fetched and extracted once and every part comes from the same snapshot. A call with `start` 0, or for a document that is no longer remembered, fetches the page again. The remembered document is whichever reading was kept, so a later part of a page read through the fallback provider does not ask that provider again.

## Reading a PDF

A response served as `application/pdf` arrives from the seam as bytes, whole: the provider refuses a PDF over its byte cap instead of cutting it, because the first megabytes of a larger file cannot be parsed. The bytes go to the same worker thread, which reads the text with [PDF.js](https://github.com/mozilla/pdf.js) through [unpdf](https://github.com/unjs/unpdf)'s build of it. The text is returned through the same contract as a page and cut into parts the same way.

**Page markers.** Each page's text follows a line of the form `[Page 3 of 15]`, so a part read from the middle of a document says where it is, and a citation can name a page. A page without text keeps its marker. Line breaks are the ones PDF.js detects from the position of the text on the page; there are no headings, lists or tables, because a PDF records where glyphs are drawn and not what they are.

**Limits.** Reading stops at `fetchPdfMaxPages` pages (500 by default). It also stops once 60% of `fetchExtractTimeoutMs` has passed (9 seconds by default): the worker then starts no further page and replies with the pages it has read, so a slow document returns its beginning instead of nothing. And it stops at a page PDF.js cannot read, with the pages before it. In each case the result says `truncated` and ends with a line saying that only part of the text is returned. On the reference host a 15-page paper (2.2 MB) takes 1.4 seconds and a 492-page publication (6 MB, 1,560,279 characters of text) 7.2 seconds, worker start-up included.

**A PDF with nothing to return is an error that says why**, never an empty result:

| The document | What the tool returns |
|---|---|
| No page yields any text (a scan: page images only) | `Error: no text could be read from this PDF (pages read: 12 of 12): it is probably a scan, and web_fetch does not read images`, code `WEB_PDF_NO_TEXT` |
| The reading stopped early and the pages it covered yield no text | `Error: no text could be read from the first 500 of this PDF's 812 pages, and the rest were not read: those pages are probably scanned images, which web_fetch does not read`, code `WEB_PDF_NO_TEXT` |
| It needs a password to open | `Error: could not read this PDF: it is password-protected`, code `WEB_PDF_UNREADABLE` |
| It is cut short or not a PDF, or its first page is damaged | `Error: could not read this PDF: it is not a readable PDF (InvalidPDFException: Invalid PDF structure.)`, code `WEB_PDF_UNREADABLE` |
| The worker runs out of time or memory before replying | `Error: could not read this PDF: extraction exceeded its 15000 ms budget`, code `WEB_PDF_UNREADABLE` |

**Reading a PDF makes no network request and opens no file.** PDF.js is given the bytes and nothing else: no URL, and no directory of fonts, character maps or image decoders to load from, which are the only inputs that make it fetch or read anything. The worker has no `fetch` either. A system-call trace of the built worker reading a 15-page paper shows no socket call, and no file opened beyond Node's own start-up files and the worker bundle.

## The extraction worker, unbuilt and built

Extraction is CPU-bound: about 0.5 seconds for an ordinary page and 4 to 5 seconds for a 2 MB article, worker start-up included. It runs in a worker thread so the thread that serves every other session keeps running, and so that a document can be stopped: the worker has a wall-clock budget (`fetchExtractTimeoutMs`) and a memory limit (`fetchExtractMemoryMb`), and it is terminated when either is exceeded, when the tool call is aborted, and after every reply. The call does not return until the thread has ended. Each call starts its own worker with an empty environment and no inherited flags; nothing is shared between two documents.

The memory limit is applied twice. V8 enforces it on the worker's heap, where a parsed page lives. A PDF's decoded streams are typed arrays, which are outside the heap and which that limit does not count, so the host also reads the worker's memory outside the heap every 100 ms and ends the worker when it passes the same number. The reading is an interrupt, so a worker busy in synchronous code still answers. A 1 MB PDF whose content stream inflates to 1 GB is ended after 3.7 seconds with the process at about 740 MB; without the reading it ran its whole 15 seconds and took the process to 2.3 GB.

At most four workers run at once in the process, across every session and every parallel call, because the limits above bound one worker and not their sum. A fifth extraction waits in line, in order of arrival; its time budget starts when its worker does, and its wait is bounded by the tool call's own budget (`fetchTimeoutMs`), which covers download, wait and extraction. Ten fetches in one batch of that 1 MB PDF took the process to 5.6 GB without the limit and to 2.5 GB with it, and thirty to the same 2.5 GB ([Agent Note](../../../.agents/notes/implemented/architecture/2026-12-23-extraction-workers-run-four-at-a-time.md)).

A reply is held to 4,000,000 characters, cut in the worker before it is copied to the host, and a result made from a cut reply is marked `truncated`. A page can be built to convert into far more than it weighs: 162 KB of HTML, 20,000 paragraphs inside 100 nested block quotes, converts in 2.7 seconds to 8,059,798 characters of markdown, because every line is prefixed once per level.

Each worker that ends without a reply is logged by the host as a warning: `web_fetch: an extraction worker ended without a reply: Error: extraction exceeded its 15000 ms budget`. The model is shown a fallback, or an error that blames the document, which is usually right. The log is where a cause on the deployment's side shows, such as a build without `lib/worker.cjs`, which fails every extraction the same way.

Source mode loads erasable-only `src/worker.ts` through Node's native type stripping. Its runtime closure (`worker.ts`, `bounds.ts`, `extract.ts`, `html-markdown.ts`, `pdf.ts`) imports only Node built-ins, relative `.ts` modules and the extraction libraries this package declares, never a workspace package, so a fresh checkout needs no built `lib/`; `tests/source-worker.compat.spec.ts` holds the closure to that. Built mode passes the sibling `lib/worker.cjs` as a filesystem path. That file is CommonJS, like the repository's other worker entries, and embeds the extraction libraries (about 4.9 MB, of which PDF.js is 1.9 MB): `defuddle/node` declares no `require` condition and `unpdf` ships ES modules only, so the CommonJS worker embeds them instead of loading them by name. PDF.js is evaluated when the first PDF arrives, so a worker that converts a page does not pay for it. `tests/built-lib.e2e.ts` reads a page and a PDF through the built entry.

The worker is a resource boundary, not a security sandbox: a worker thread shares the process and can reach Node's built-in modules. It bounds what a hostile page can cost, and keeps a library's accidental network call from succeeding; it does not contain code execution in the parsing libraries, which have none by design (no `eval`, no script execution, no resource loading).

## Config

| Key | Default | Meaning |
|---|---|---|
| `search` | `true` | Register `web_search`. |
| `fetch` | `true` | Register `web_fetch`. |
| `searchMaxResults` | `8` | Upper bound on sources returned by one `web_search` call (the seam truncates a longer provider list and flags it). |
| `fetchTimeoutMs` | `30000` | Cooperative tool-call timeout budget (ms) for `web_fetch`. |
| `searchTimeoutMs` | `30000` | Cooperative tool-call timeout budget (ms) for `web_search`. |
| `fetchExtractTimeoutMs` | `15000` | Wall-clock budget (ms) of the worker that extracts one HTML page or reads one PDF, start-up included and time spent waiting for a turn excluded. The whole-page fallback gets half of it; a PDF's pages get 60% of it. At most 2147483647, the longest delay a Node timer takes. |
| `fetchExtractMemoryMb` | `512` | Memory limit (MiB) of that worker, applied to its heap and again to the memory it holds outside the heap. |
| `fetchPdfMaxPages` | `500` | The most pages read from one PDF. |

`fetchTimeoutMs`/`searchTimeoutMs` declare each tool's cooperative timeout budget (attached as `ToolDefinition.timeoutMs`), enforced by [`@neo/tool-call-timeout-policy`](../../guard/timeout-policy/README.md); the model-facing schema exposes no timeout argument. The extraction budget runs inside `fetchTimeoutMs`: a download followed by a full extraction and a full fallback (15 s + 7.5 s by default) can exceed 30 s, in which case the tool-call timeout ends the call and kills the worker. The defaults were set on a page at the 5 MB download cap, which extracts in 8 to 9 seconds and needs between 128 and 256 MiB of heap on the reference host. A PDF uses far less: the 492-page publication above peaks at 58 MB of heap and 12 MB outside it.

`fetchMaxOutputChars` is gone: the size of a result is now the model's `max_chars`, bounded at 100,000. A deployment that still sets the key loads as before and the value is ignored.

```yaml
- id: tool-web
  name: '@neo/tool-web'
```

## Stable registration

Tool registration follows product **enablement**, not backend availability. A tool stays visible even when its selected provider is missing, misconfigured, ambiguous, or temporarily unavailable; the seam resolves the provider at execution time and execution fails with a structured `WebError` (e.g. `WEB_PROVIDER_UNAVAILABLE`, `WEB_PROVIDER_AMBIGUOUS`), which `ToolRuntime.execute()` turns into an error tool result the model can read and hooks/UI can route on. This keeps the model schema stable without making plugin load order, credential state, or HMR timing part of the model-facing contract. To remove a web tool entirely, disable it here in config.

The tool never calls a provider's `available()` and never enumerates providers — its only execution path is `ctx.web.search()` / `ctx.web.fetch()`, and provider unavailability reaches it as the structured `WebError` codes selection throws at execution time. Provider selection stays entirely inside the seam, with one owner.

## Model Experience

### System prompt

#### What the model sees

Search and fetch contribute the web-search and web-fetch guidance below. Search chooses its fetch-enabled or search-only text from config at registration time. A scoped tool restriction does not remove these independently registered sections.

##### Web search guidance with fetch enabled

```markdown
Use the web_search tool to discover current information on the web. It returns an optional answer plus a list of source URLs. Follow up with web_fetch when you need the full content of a specific result, and cite the relevant URLs as markdown links.
```

##### Web search-only guidance

```markdown
Use the web_search tool to discover current information on the web. It returns an optional answer plus a list of source URLs. Use the returned source snippets when available, and cite the relevant URLs as markdown links.
```

##### Web fetch guidance

```markdown
Use the web_fetch tool to read a specific HTTP(S) URL (for example a result from web_search). It returns the main content of a web page as markdown, or the text of a PDF, one part at a time: when the result says more follows, call it again with the start it gives. Cite the URL as a markdown link when you use its content.
```

#### Token effect

Fixed guidance cost per request for each config-enabled tool, even when a restriction hides its schema. Toggling fetch changes the search guidance as well as registering or removing the fetch section.

#### KV Cache effect

Prefix-stable while enabled tools, scope, and guidance text are unchanged. Config enablement—including toggling fetch's search-guidance branch—or plugin lifecycle may invalidate reuse from the first changed prompt section; scoped schema restrictions do not remove it.

### Tool schemas

#### What the model sees

The model sees the generated [`web_search` and `web_fetch` schemas](../../../docs/tool-catalog.md#neotool-web). Result-count and timeout budgets are deployment settings, not model arguments. `web_fetch` is described as `Fetch an HTTP(S) URL and return its main content as markdown, one part at a time. Reads PDFs too.` Under Code Mode its output schema is also part of the request, as the TypeScript declaration of the value a program receives; the property names are short and only `next` and `truncated` carry a description for that reason.

#### Token effect

Fixed schema cost per request; config disablement removes both schema and guidance, while a scoped restriction removes only the schema.

#### KV Cache effect

Prefix-stable while definitions and visibility are unchanged. Config enablement, plugin lifecycle, or scoped restrictions may invalidate reuse from the first changed schema token.

### Search result

#### What the model sees

The optional provider-owned answer is followed by `Sources:` and data-dependent lines shaped exactly `- [<title-or-url>](<url>)`, optionally suffixed ` — <snippet> (<publishedAt>)`. With neither answer nor sources the result says `No results found.` A capped list adds `(Showing the first <count> sources. Refine the query for more.)`; every result ends `Cite the relevant URLs above as markdown links in your answer.`

#### Token effect

Data-dependent results are resent until compaction and sources are capped by `searchMaxResults`.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Fetch result

#### What the model sees

A successful fetch starts with `Fetched <finalUrl> (HTTP <statusCode>)`. When the page states them, the next lines are `Title: <title>` and one line of `Author: <author> · Published: <date> · Site: <site> · Words: <count> · Pages: <count>`, with the absent fields left out (a PDF states at most a title, an author and its pages). A blank line follows, then the part's content; in a PDF each page starts with a `[Page <n> of <N>]` line. What comes after the content depends on the part:

```text
(Characters 0-30000 of 249333. More follows: call web_fetch again with the same url and start=30000.)
(Characters 240000-249333 of 249333. This is the end of the text.)
(This page was cut at a size limit, so the text ends before the page does.)
(Only part of the text of this PDF is returned, so it ends before the document does.)
(This page could not be converted to markdown; the text above is its HTML as received.)
(No readable text was found in this page; it may be built by JavaScript. Call web_fetch again with format="raw" for its HTML as received.)
(The response body is empty.)
```

A short page returned whole has no closing line. The line that announces more text names the exact `start` to pass, so the model copies a number and does no arithmetic. A program receives the same facts as fields (`content`, `start`, `totalChars`, `next`, `truncated`, `kind`, `pages`, and the metadata). Failures become `Error: <message>`. A PDF without text to return is one of them, and its message says which case it is ([the four cases](#reading-a-pdf)). A request that got no usable response names its cause, as the [fetch provider](../web-fetch-http/README.md#network-failures) writes it: `Error: web fetch failed: connection refused by <host>:<port> (ECONNREFUSED)`, `Error: web fetch failed: TLS certificate problem: certificate has expired (CERT_HAS_EXPIRED)`. Queries and URLs remain in call history.

#### Token effect

One part is at most 30,000 characters by default and 100,000 on request; retained call arguments and results are resent until compaction, and timeout policy can replace a late result with a short error. Main-content extraction is what makes a part worth its tokens: a 2 MB encyclopedia article is 249,333 characters of markdown instead of 688,002 for the whole page.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Argument errors

#### What the model sees

Blank inputs become exactly `Error: query must be a non-empty string` or `Error: url must be a non-empty string`. A `web_fetch` start below 0 becomes `Error: start must be 0 or greater`, a `max_chars` outside its range `Error: max_chars must be between 1 and 100000`, and a start at or after the end of the text `Error: start <n> is past the end of the text (<total> characters)`. A `web_search` page below 1 becomes `Error: page must be 1 or greater`, and a language that is not a 2- or 3-letter code with an optional 2-letter region becomes `Error: language must be a language code such as "es" or "en-US"`; an accepted language is sent in canonical case (`EN-us` → `en-US`). A `time_range` or `format` outside its values, or a `page`, `start` or `max_chars` that is not an integer, is rejected by the schema before the tool runs.

#### Token effect

Only the failing call adds these retained tokens.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **Pages built by JavaScript return almost nothing unless the deployment runs the browser fallback** — the tool reads the HTML the server sends and runs no script. A single-page application yields its shell text (often a line asking for JavaScript), or the no-readable-text line when it has none. `format: raw` shows the HTML, which sometimes embeds the data as JSON. A deployment that runs [`@neo/web-fetch-browser`](../web-fetch-browser/README.md) and names it as the fallback reads such a page [a second time](#reading-a-page) through a browser.
- **The second reading is decided on word count, not on meaning** — a page whose shell text already has 40 words is not read again, though its content is still missing, and a short page that is complete and carries a script is rendered once for nothing (0.6 to 0.9 seconds in the measurements). A site that answers the browser with the same refusal as a plain client (an interactive anti-bot challenge) stays unread.
- **A page read through the fallback has no closing line that says so** — the result has the same shape either way, and the `Fetched <url> (HTTP <status>)` line shows the URL and status the browser ended on.
- **Main-content extraction can leave out something that matters** — Defuddle keeps what it judges to be the article and drops navigation, sidebars, comments and footers; on an index, a search-result page or a page whose content is a table of links it may keep too little. Below 40 words the whole page is used instead; above that the extraction is trusted. `format: raw` is the way to see everything the server sent.
- **Every HTML fetch pays for a worker** — each call starts a thread and loads the extraction libraries, about 0.4 to 0.6 seconds before any parsing. No worker is kept warm, because a fresh thread per page is what makes the limits and the kill simple; a warm pool is the optimization to make if this cost shows in a deployment's timings.
- **The extraction worker bounds resources; it is not a sandbox** — see [above](#the-extraction-worker-unbuilt-and-built). Memory outside the heap is read every 100 ms, not accounted on allocation, so a parser that doubles a buffer can pass the limit by one doubling before the worker is ended.
- **Extractions wait for each other, across sessions** — four run at once in the process. A batch of ten fetches is extracted in three rounds, and a session that sends many slow documents delays the extractions of the others by up to `fetchExtractTimeoutMs` per round. A call whose download, wait and extraction together exceed `fetchTimeoutMs` fails with the tool-call timeout.
- **A scanned PDF cannot be read** — there is no OCR. A document whose pages are images returns the no-text error; one that mixes scanned and text pages returns the text pages, and the scanned ones are bare page markers.
- **A password-protected PDF cannot be read** — there is no way to supply the password. A PDF that only restricts printing or copying opens without one and is read.
- **PDF text is plain text in the order the file draws it** — no headings, no tables, no reading-order repair: a table reads as its cells one after another, and running headers, footers and page numbers are part of each page's text.
- **Some PDFs in Chinese, Japanese or Korean lose text** — a font that relies on one of Adobe's predefined character maps, instead of embedding its own mapping to Unicode, needs map files this package does not ship; its text is skipped without a warning, and a document made only of such fonts returns the no-text error, whose guess that it is a scan is then wrong.
- **A PDF is recognized by its declared content type only** — one served as `application/octet-stream` is refused as an unsupported type, whatever its URL ends in.
- **A long PDF returns its beginning** — past `fetchPdfMaxPages` pages, or past 60% of the extraction budget, the remaining pages are not read and cannot be asked for: `start` addresses the text that was extracted, not the document.
- **A damaged PDF can return less than it holds** — a page PDF.js cannot open ends the reading there: the pages before it are returned and the ones after it are not tried, and when it is the first page the file is reported unreadable. A page whose content stream is corrupt can lose its text without an error, and a damaged page tree can make PDF.js count fewer pages than the file has.
- **Parts are cut in characters, not at paragraph or sentence ends** — a part can end in the middle of a table or a sentence; the next part continues from that exact character. Offsets count UTF-16 code units, so a character outside the Basic Multilingual Plane counts as two.
- **A default result can still spill when the URL is long once encoded** — the result names the final URL percent-encoded, and a URL written with hundreds of non-ASCII characters grows several times over (nine characters for each Chinese or Japanese one), past the room the default part leaves under the spill threshold.
- **A later part can come from a different snapshot** — when the remembered document has expired or been dropped (10 minutes, 8 documents, 4,000,000 characters), a call with `start` above 0 fetches the page again; if the page changed in between, the offsets no longer line up with the earlier parts. A document longer than 4,000,000 characters is never remembered, so every part of it is a new fetch and extraction. The memory lives in the process and a restart forgets it.
- **The memory is keyed by the session and the URL as written** — `https://a.test/x` and `https://a.test/x#top` are two documents, and a redirect target is not recognized as the page it came from. A subagent is its own session, so it fetches again what its parent has just read. All sessions share the one budget of 8 documents and 4,000,000 characters, so a busy session can push out another's document, which then costs that session a new fetch.
- **Text past 4,000,000 characters is not returned** — the worker cuts a longer conversion or PDF text there and the result is marked `truncated`. A real page does not come near it under the default 5 MB download cap; the cap is for a page built to convert into far more than it weighs.
- **A document can imitate the lines the tool writes** — the closing notes follow the content and a PDF's page markers sit inside it, all as plain text, so a page can contain a line that reads like `More follows: call web_fetch again…` or `[Page 3 of 15]`. The `Fetched …` line and the metadata lines come before the content and cannot be displaced by it, and a program reads the same facts as fields, which a document cannot write.
- **HTML→markdown conversion degrades on inputs GFM cannot represent** — table `colspan` is ignored because GFM has no spanning cells, and a page nested more than 512 elements deep is not converted at all and comes back as HTML ([archived dependency decision](../../../.agents/notes/archived/simplification/2026-07-26-turndown-for-tool-web-html-markdown.md)).
- **Site metadata is whatever the page claims** — title, author, date and site come from the page's own markup, each cut to 300 characters on one line with control characters removed. A page can state anything there, including text that reads like another field of the same line.
- **No summarization mode** — `web_fetch` has no `prompt` argument and never asks a model to condense a page; `max_results` stays a config bound. Both are named later steps in [the seam Agent Note](../../../.agents/notes/implemented/architecture/2026-06-24-web-capability-seam.md).
- **A search refinement the selected provider cannot express is dropped without a word to the model** — `page`, `time_range` and `language` all apply under SearXNG, the provider the base bundle selects; under Exa or Perplexity `page` and `language` do nothing, so asking for page 2 returns the first page again ([Agent Note](../../../.agents/notes/implemented/feature/2026-12-23-web-search-page-time-range-language.md)).
- **`page` is the provider's page, not a continuation of the capped list** — one SearXNG page holds about 20 results and the tool keeps the first `searchMaxResults` (8) of it, so page 2 starts after the provider's whole first page and the results between the cap and the end of page 1 are never shown; raise `searchMaxResults` to see them.
- **`language` takes a language and an optional region only** — a script subtag (`zh-Hans-CN`) or a numeric region (`es-419`) is rejected here because SearXNG answers HTTP 400 to both.
- **No web-specific permission policy** — both tools execute without requesting `ctx.approval`; a deployment that needs confirmation must add a `tools/pre-execute` policy, and the package does not define persistent URL/domain grants.
