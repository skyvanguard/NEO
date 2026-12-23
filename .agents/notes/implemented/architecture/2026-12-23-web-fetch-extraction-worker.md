# Agent Note: page extraction runs in a worker thread with a time budget and a heap limit

Status: implemented

## Problem

Turning a fetched page into markdown is CPU-bound work on input chosen by whoever wrote the page. The harness is one Node process that serves every session, so a conversion that takes four seconds on the main thread stalls every other session's stream for four seconds, and a page built to be slow or large stalls them for as long as it likes. The earlier implementation ran turndown synchronously on the main thread and bounded the damage by converting at most 200,000 characters. Extracting the main content of a whole page ([main-content extraction](../feature/2026-12-23-web-fetch-extracts-main-content.md)) removes that bound: a 2 MB article takes 3.7 seconds to extract in-process, and it must be read whole.

## Decision

`@neo/tool-web` runs each extraction in a fresh `worker_threads` worker (`src/extraction.ts` on the host side, `src/worker.ts` as the entry).

**Limits and the kill.** The worker has a wall-clock budget (`fetchExtractTimeoutMs`, default 15,000 ms, start-up included) and a V8 old-generation heap limit (`fetchExtractMemoryMb`, default 512 MiB). It is terminated when the budget runs out, when it crosses the heap limit (Node reports `ERR_WORKER_OUT_OF_MEMORY`), when the tool call's signal aborts, and after every reply. `worker.terminate()` interrupts running JavaScript, so a parse stuck in a loop ends too. The host awaits the termination before it settles: when `web_fetch` returns or fails, no thread is left parsing. The first event decides the outcome and later ones are ignored, so a worker that replies and then throws still yields its reply.

**What the worker is given.** An empty environment (`env: {}`), no inherited flags (`execArgv: []`), captured and discarded output streams, and one task as `workerData`. It posts one reply and nothing else crosses the boundary. A reply without `markdown` means the page cannot be converted, and the host then uses the HTML it already holds, so a 5 MB body is never copied back. The entry deletes `fetch`, `WebSocket`, `EventSource` and `XMLHttpRequest` from its globals before it parses.

**Degrading, not failing.** A worker that times out, runs out of heap or dies is the page's doing, not the caller's. The host then starts a second worker that converts the whole page with turndown on half the budget, and if that fails too it returns the HTML as received. Only the caller's own abort ends the call with an error (`WEB_ABORTED`).

**The defaults.** Measured on the reference host, worker start-up included: an ordinary documentation page 0.9 to 1.4 seconds, a 2 MB article 4.4 to 5.6 seconds, a synthetic page at the provider's 5 MB download cap 7.5 to 9 seconds. The 5 MB page runs out of heap at 128 MiB and completes at 256 MiB. Fifteen seconds and 512 MiB are roughly twice what the largest page the provider can deliver needs.

**Unbuilt and built.** The pattern is the one `@neo/code-runtime-worker-thread` established. From source, the host passes `src/worker.ts` and Node strips its types; the worker's runtime closure is a few erasable-only files that import Node built-ins, each other by `.ts` name, and the extraction libraries, never a workspace package. From the built library, the host passes the sibling `lib/worker.cjs`, produced by a package-local tsdown config as its own single-entry bundle. That bundle embeds the extraction libraries (3.04 MB, and 4.91 MB since PDF.js joined them): `defuddle/node` declares only an `import` export condition, so a CommonJS file cannot `require` it, and a self-contained file resolves nothing at spawn time. linkedom's optional `canvas` peer stays external; it is not installed and linkedom falls back when the require fails.

**Tests.** `extraction.spec.ts` uses real workers: the source entry for the production path, and small fixture entries that spin, exhaust a 16 MiB heap, throw, exit without replying, and reply before throwing. `source-worker.compat.spec.ts` walks the worker's source closure and holds every import to the rule above. `built-lib.e2e.ts` reads a page through `lib/index.js` and `lib/worker.cjs` in plain Node and is listed in the built-artifact smoke gate. Because v8 coverage does not see code that runs inside a worker, the extraction functions are also unit-tested in-process (`extract.spec.ts`, `html-markdown.spec.ts`), and `worker.ts` is the only file excluded from coverage, by the repository's existing rule for worker entries.

## Alternatives considered

- **Stay on the main thread with a size cap.** This is what the change replaces. Any cap small enough to bound the stall is small enough to cut the article.
- **A child process.** A process boundary is stronger: an operating-system memory limit, a separate address space, the option of a sandbox. It costs a slower start and a serialization of the page over a pipe, and the repository's sandbox seam is built around shell commands, not a parser. Not chosen now; it is the direction to take if extraction ever has to be treated as hostile code and not as hostile input.
- **One long-lived worker, or a pool.** It would save the 0.4 to 0.6 seconds each page pays to start a thread and load the libraries. Rejected for now: a fresh thread per page is what makes the heap limit per page, the kill safe (nothing else is running in it) and the state between two pages empty. It is the optimization to make if start-up shows in a deployment's timings.
- **Leave the extraction libraries external to `worker.cjs`.** Smaller file, and one copy on disk. Not possible as CommonJS because of Defuddle's export map; an ESM worker entry would contradict the workspace constraint that a `./worker` export ships `lib/worker.cjs`, and the packaged-binary Worker hook the reference package documents expects CommonJS.
- **Await nothing and let a killed worker die in the background.** Simpler, and the result is the same most of the time. Rejected because "aborted" should mean the work has stopped, and because the test that proves the kill needs the thread to be gone when the promise settles.

## Consequences

- The worker bounds resources; it is not a security sandbox. A worker thread shares the process and can load Node's built-in modules. What protects the host from a page is that the libraries execute nothing from it (no script evaluation, no resource loading, no `eval`), plus the limits; a code-execution bug in a parsing library would not be contained.
- The heap limit covers V8's old generation. Memory allocated outside the JavaScript heap is not limited by it; once PDFs made that matter, the host began reading it and applying the same number ([memory outside the heap](2026-12-23-extraction-worker-limits-memory-outside-the-heap.md)).
- Every HTML fetch pays for a worker start: about half a second before parsing begins.
- A download followed by a full extraction and a full fallback can exceed the tool-call budget (`fetchTimeoutMs`, 30 seconds by default). The tool-call timeout then ends the call, and its abort kills the worker.
- The structured clone of the page into the worker and of the reply back happens on the main thread. It is a memory copy of at most a few megabytes.
- `packages/web/tool-web/lib/worker.cjs` is a 3 MB build product, and `@neo/tool-web` is the second package with its own tsdown config for a worker entry.
