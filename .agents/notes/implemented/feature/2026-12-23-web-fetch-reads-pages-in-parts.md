# Agent Note: web_fetch returns one contract, and reads long pages in parts

Status: implemented

## Problem

Three limits stood between a long page and the model, and none of them offered a way forward. The fetch provider cut the decoded body at 100,000 characters (`maxBodyChars`), before extraction, so the cut fell in a page's menus. The tool cut its rendered output at 200,000 characters (`fetchMaxOutputChars`) and said only that the content was truncated. And a result above 50,000 bytes was moved out of the conversation into a spill file by `@neo/spill-policy`, so in practice the model saw a preview and had to go and read a file with other tools.

The two ways of calling the tool also disagreed. A direct call returned rendered markdown. A program run by Code Mode received the canonical value, which was the seam's `WebFetchResult`: raw HTML, with no title and no way to tell how much was missing.

## Decision

**The provider returns the whole body.** `maxBodyChars` is removed from `@neo/web-fetch-http`. The byte cap (`maxResponseBytes`, 5 MB) is the size limit, and `truncated` now means exactly one thing: the download was cut there.

**The tool returns a part.** `web_fetch` gains `start` (a character offset, default 0) and `max_chars` (1 to 100,000). The extracted text is cut in UTF-16 code units, the unit of `String.prototype.slice`, and never inside a surrogate pair. Without `max_chars` a part is 30,000 characters and at most 43,000 UTF-8 bytes: 30,000 characters of Latin text are about 30,000 bytes, but the same count of Chinese text is 90,000, and the second bound keeps a default result under the 50,000-byte spill threshold in any script. The 7,000 bytes left over hold the rest of the result: a URL of 2,048 characters as returned, four metadata fields of 300 three-byte characters, and the closing notes (the first choice, 45,000, left that case 950 bytes over, which review found). A URL written with many non-ASCII characters comes back percent-encoded and longer, and its default result can still spill. A test reads that threshold from the base bundle's `cordis.patch.yml` and checks the default part against it in four scripts, and another checks the largest result. An explicit `max_chars` is honored in characters; asking for 100,000 does spill, and that is the caller's choice.

**The result says how to continue, without arithmetic.** Every result carries `totalChars`, the part's `start`, and `next`: the `start` of the following part, absent at the end. The text of a direct call ends with a line that names the number to pass: `(Characters 0-30000 of 249333. More follows: call web_fetch again with the same url and start=30000.)`.

**`format`.** `markdown` (the default) returns an HTML page as its main content. `raw` returns the body as received, in the same parts. A body that is not HTML (JSON, plain text, XML) is returned unchanged in either format, and `kind` says which of the three (`markdown`, `html`, `text`) the content is.

**One contract.** The canonical value is `WebFetchOutput`: `url`, `statusCode`, `kind`, the optional metadata (`title`, `author`, `published`, `site`, `wordCount`), `content`, `start`, `totalChars`, `next`, `truncated`. A program receives it. The text of a direct call is a function of that value and the requested format, and of nothing else, so the two paths cannot drift apart. A non-2xx response is still a value, not an error. The names are short and only `next` and `truncated` carry a description, because under Code Mode the output schema is rendered as a TypeScript declaration into every request's prefix.

**One fetch per page.** The tool remembers the documents it has just read: for 10 minutes, at most 8 documents and 4,000,000 characters in total, oldest dropped first, keyed by the session that read it, the URL as the model wrote it and the format. One tool registration serves every session of a preset, so the session is part of the key: without it a session that asked for part two of a URL would be handed the text another session fetched, which matters when the URL carries a token that has since expired. A call with `start` above 0 reads from the remembered document; a call with `start` 0 always fetches again. Reading a 249,333-character article in nine default parts therefore costs one download and one extraction (4 to 5 seconds) and not nine, and all nine parts come from one snapshot of the page.

`fetchMaxOutputChars` is removed from `@neo/tool-web`. Both removed keys are ignored when a deployed config still sets them, which a test pins for each plugin.

## Alternatives considered

- **Raise the caps and let the spill file hold the rest.** The model then reads a page through `read` and `grep` on a file path, with a preview in between, and a program still receives whatever the cap allowed. Rejected: reading a page should not need a second tool, and the spill path exists for results that are large by accident.
- **Return the whole text to programs and parts only to direct calls.** A program can hold 250,000 characters without spending context. Rejected because it makes two contracts: the same call would mean different things depending on who made it, and a program that returns the content hands the whole page to the model anyway. A program that wants everything loops on `next` or asks for 100,000 characters at a time.
- **Page numbers.** `page: 2` is shorter than `start: 30000`. Rejected: a page number only means something together with the part size it was computed with, so changing `max_chars` between calls would silently skip or repeat text. An offset is the same text whatever the size.
- **An opaque continuation token.** It would let the tool bind a continuation to a snapshot. Rejected: it must be kept server-side or signed, the model has to copy a long string exactly, and a numeric offset can also be chosen freely (the last 5,000 characters of a page).
- **Cut at paragraph boundaries.** Nicer to read. Rejected for now: it makes part sizes irregular and `next` harder to predict, and markdown block boundaries inside tables and code fences are not obvious. The next part starts at the exact character the last one ended on, so nothing is lost.
- **Count in bytes or tokens.** Bytes split characters; tokens depend on a tokenizer the tool does not have. Characters are what a program's `slice` uses, so a program can reason about offsets with its own string functions.
- **No memory: fetch and extract for every part.** Simplest, and stateless. Rejected on cost (a long article would be downloaded and extracted once per part) and on correctness (a page that changes between two calls shifts every offset).
- **Key the memory by the final URL.** It would let a redirected URL and its target share an entry. Rejected because a later part is asked for with the URL the model already used, and the final URL is not known until the fetch has been made.

## Consequences

- The `web_fetch` schema grows by three optional parameters and its output declaration from four top-level properties to thirteen; the request prefix changes once at deployment.
- `truncated` in the canonical value means the text itself stops before the document does: the download was cut, the extracted text passed the 4,000,000-character cap of [the extraction worker](../architecture/2026-12-23-web-fetch-extraction-worker.md), or the reading of a PDF stopped before its last page (the page limit, the time budget or a page that cannot be opened). The UI card's `truncated` means the result is partial for either reason (the text stops early, or more parts follow), which is what a reader of the card needs.
- The memory holds up to 4,000,000 characters (about 8 MB) per tool registration, shared by all its sessions, and is lost on restart. A subagent is a session of its own and fetches again what its parent read. When it has dropped a document, a later part is read from a new fetch; if the page changed in between, the offsets no longer line up. A document above 4,000,000 characters is never remembered.
- A part can end in the middle of a sentence or a table.
- Offsets count UTF-16 code units, so an emoji counts as two characters.
- Deployments that tuned `maxBodyChars` or `fetchMaxOutputChars` keep loading; the values have no effect and the keys should be deleted from their config.
