# Agent Note: web_fetch reads the text of a PDF

Status: implemented

## Problem

`web_fetch` refused every PDF with `WEB_UNSUPPORTED_CONTENT_TYPE`. For research that is a large hole: papers, standards, annual reports, manuals and court and government documents are published as PDF, and a search result that points at one was a dead end. The seam's design named a `pdf` body kind as deferred work from the start ([the web capability seam](../architecture/2026-06-24-web-capability-seam.md)); nothing in the harness could read one.

## Decision

**The seam carries the bytes.** `WebFetchBody` gains a third arm, `{ kind: 'pdf'; bytes: Uint8Array }`. The provider classifies `application/pdf` and returns the file as received; `@neo/tool-web` turns it into text. The seam note had planned for the provider to decode. That plan predates the extraction worker: reading a PDF is CPU-bound parsing of a file its author controls, which is exactly what `tool-web` already runs in a worker thread with a time budget and a memory limit ([the extraction worker](../architecture/2026-12-23-web-fetch-extraction-worker.md)). Decoding in the provider would have put that work on the main thread or given the provider a second worker of its own.

**A PDF is fetched whole or not at all.** The provider holds a PDF to its own cap, `maxPdfBytes` (20 MB by default), separate from the 5 MB cap on text. A PDF over the cap is refused with `WEB_FETCH_TOO_LARGE`, whether the server declared its length or the stream simply grew past the cap. Text over its cap is cut and marked `truncated`, because the first megabytes of a page are readable; the first megabytes of a PDF are not, since the cross-reference table that locates every object is at the end of the file. Twenty megabytes covers papers, reports and book chapters, where 5 MB would refuse an ordinary illustrated report (the arXiv paper used for testing is 2.2 MB for fifteen pages). The file is in memory once in the provider and once more in the worker. The provider decides by the declared content type and does not sniff the body, so a PDF served as `application/octet-stream` stays unsupported. Its `Accept` header now names `application/pdf`.

**The same contract, with page markers.** The text of a PDF is one more document `web_fetch` reads in parts ([reading pages in parts](2026-12-23-web-fetch-reads-pages-in-parts.md)): same `start`, `max_chars`, `next` and `totalChars`, same memory of the document between calls. Three things differ. `kind` is `pdf`. The value carries `pages`, and the title and author the file's information dictionary states (bounded like a page's metadata). And each page's text follows a line of the form `[Page 3 of 15]`, so a part read from the middle of a document says where it is and an answer can cite a page. A page without text keeps its marker, which keeps the numbering honest in a document that mixes text pages and scanned ones. `format: raw` returns the same text: the bytes of a PDF are not text, so there is nothing rawer to give.

**Limits.** The worker reads at most `fetchPdfMaxPages` pages (500 by default). It also stops starting pages once 60% of the extraction budget has passed (9 of 15 seconds by default) and replies with what it has read. Without that soft stop a slow document would run into the host's hard deadline and lose every page already read. A reading that stopped early sets `truncated` and ends with a line saying only the first pages were read. The memory limit that ends a hostile file is described in [its own note](../architecture/2026-12-23-extraction-worker-limits-memory-outside-the-heap.md).

**No text is an error that says why.** A PDF has no other form to fall back to, unlike an HTML page, which can always be returned as received. So each way of having nothing to return is a `WebError` with its own sentence: `WEB_PDF_NO_TEXT` for a document none of whose pages yields text (`no text could be read from this PDF (pages read: 12 of 12): it is probably a scan, and web_fetch does not read images`), and `WEB_PDF_UNREADABLE` for a password-protected file, a damaged one, and a worker that ran out of time or memory, each with its reason. An empty successful result would have told the model the document says nothing.

**The library: unpdf 3.1.0.** It is a thin wrapper by the unjs maintainers around a build of Mozilla's PDF.js (version 6.5.438) made for runtimes without a DOM. What was checked, against the criteria the task set:

- Licence. unpdf is MIT. The PDF.js it embeds is Apache-2.0, and the package ships the licence texts of PDF.js and of its image decoders in `dist/licenses/`. The licence headers survive into `lib/worker.cjs`.
- Maintenance. Releases 2.2.1 to 3.1.0 were published between 15 November and 12 December 2026. PDF.js itself is the parser Firefox ships.
- No native build step. unpdf has no dependencies and no install script. Its two peer dependencies (`pdfjs-dist` and `@napi-rs/canvas`, which is a native module) are optional, are only needed to render pages to images, and are not installed here.
- No `eval`. The published files contain no `eval(` and no `new Function`, and neither does the worker bundle built from them.
- No network and no font fetching at parse time. PDF.js fetches or reads a file in exactly these cases: when it is given a URL instead of data, and when it is given a directory of standard fonts, character maps or WebAssembly decoders to load from. `src/pdf.ts` passes the bytes and none of those. unpdf fills the directories in only when `pdfjs-dist` is installed, which it is not, and the built worker defines that lookup away. The worker also deletes `fetch` from its globals before any parsing. A system-call trace of the built worker reading the fifteen-page paper shows no `socket` or `connect` call and no file opened beyond Node's start-up files and the bundle.

**Bundling.** unpdf ships ES modules only and loads PDF.js through a dynamic import. The worker bundle is CommonJS and one file, so the build inlines that import (`codeSplitting: false`); PDF.js is still evaluated only when the first PDF arrives, and a worker that converts an HTML page does not pay for it (0.47 seconds for a small page, inside the 0.4 to 0.67 seconds measured before PDF.js was in the bundle). The bundle grew from 3.05 MB to 4.91 MB.

**Measured.** On the reference host, through the built worker, start-up included: the fifteen-page arXiv paper (2.2 MB) gives 39,865 characters in 1.4 seconds; a 492-page NIST publication (6 MB) gives 1,560,279 characters in 7.2 seconds, with 58 MB of heap and 12 MB outside it at the peak.

**Tests.** `tests/pdf-fixture.ts` writes small valid PDFs (text pages, pages without text, an information dictionary), so the ordinary cases need no binary fixture; the one binary file is a password-protected PDF made with Ghostscript, which needs encryption the builder does not do. `pdf.spec.ts` runs the extraction in-process against the real PDF.js. `extraction.spec.ts` and `tool-web.spec.ts` run it in the real worker, the second through the tool registry. `integration.spec.ts` serves a PDF over loopback HTTP through the real provider. `built-lib.e2e.ts` reads one through `lib/worker.cjs`.

## Alternatives considered

- **`pdfjs-dist` directly.** It is the same parser without the wrapper. The package is 37.6 MB unpacked and declares the native `@napi-rs/canvas` as an optional dependency, which pnpm installs by default. unpdf's build leaves out the viewer layers and is 2.5 MB with no dependency at all. The cost of the wrapper is trusting one more publisher for a build of code that is otherwise Mozilla's; the version is pinned exactly for that reason.
- **`pdf-parse`.** Version 2.4.5 depends on `pdfjs-dist` and has `@napi-rs/canvas` as a hard dependency: a native binary on every host, for a feature (rendering) this tool does not use. 21.3 MB unpacked.
- **`pdf2json`.** Not examined beyond its manifest (Apache-2.0, 11.9 MB unpacked): unpdf already met every criterion at a fifth of the size.
- **Shelling out to `pdftotext`.** Poppler's tool is on the reference host and has a layout mode PDF.js lacks. It is a system package that would have to be installed on every host, it runs as a separate process outside the worker's limits, and the repository's sandbox seam would have to wrap it. A deployment-level dependency for one content type was not worth it.
- **Decoding in the provider**, as the seam note planned. Rejected for the reason given in the first decision.
- **Markdown structure for PDFs.** Guessing headings from font sizes and tables from glyph positions is a project of its own with many wrong guesses. Plain text with page markers is honest about what a PDF records.
- **Returning the pages read before a damaged page.** A page tree that points at a missing page now fails the whole reading. Skipping the page was possible, at the cost of another outcome the model has to be told about, for a defect that is rare in published documents.
- **Shipping the character maps for Chinese, Japanese and Korean.** Fonts that rely on Adobe's predefined maps need files that only `pdfjs-dist` carries, and reading them is file access at parse time. Their text is skipped for now; see the consequences.

## Consequences

- `web_fetch` reads text PDFs up to 20 MB and 500 pages, and says so in its description (`Reads PDFs too.`) and guidance. The arXiv paper that returned `WEB_UNSUPPORTED_CONTENT_TYPE` now returns its text with the sentence that was searched for.
- A new direct dependency, pinned exactly: `unpdf` 3.1.0, published eleven days before this change. Every host needs `pnpm install`.
- The model-facing output declaration gains `pages` and the `pdf` kind, and `truncated` now also means that a PDF was not read to its last page. The `format` argument is described as changing HTML only.
- A scanned PDF returns an error and no text: there is no OCR. A password-protected PDF cannot be read. A PDF that relies on predefined CJK character maps loses that text without a warning, and one made only of such fonts is reported as probably a scan, which is the wrong guess.
- PDF text has no structure beyond pages and lines. Tables read as their cells in drawing order, and running headers and footers are part of every page.
- A long PDF returns its beginning. The pages after the limit cannot be asked for.
- A consumer of `ctx.web.fetch()` now has to handle a body without `content`. In this repository `tool-web` is the only one.
