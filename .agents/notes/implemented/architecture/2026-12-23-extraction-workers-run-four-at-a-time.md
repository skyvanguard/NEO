# Agent Note: at most four extraction workers run at once

Status: implemented

## Problem

Every `web_fetch` of an HTML page or a PDF starts its own worker thread ([the extraction worker](2026-12-23-web-fetch-extraction-worker.md)), and each worker has a time budget and a memory limit that covers its heap and the memory it holds outside it ([memory outside the heap](2026-12-23-extraction-worker-limits-memory-outside-the-heap.md)). Those limits bound one worker. Nothing bounded how many run together: the tool is concurrency-safe, a turn may run ten calls in parallel, a `run_code` program may dispatch ten more, and one process serves every session.

Measured on the reference host: ten fetches in one batch of a 1 MB PDF whose content stream inflates to 1 GB each ended with `extraction exceeded its 512 MiB memory limit`, as designed, and together took the process from 134 MB to 5.6 GB before they did. The per-worker limit worked ten times; the sum is what the host pays. A page or a user that gets the model to read several such documents at once, or a few sessions doing it together, can exhaust the memory of a small host, and the kernel's out-of-memory killer then ends every session, not one fetch. The security review of the branch found it.

## Decision

`runExtraction` takes one of four process-wide turns before it starts a worker and gives it back when the worker has ended. A fifth extraction waits in line, first come first served, and its worker starts when a running one settles. `ConcurrencyLimit` in `packages/web/tool-web/src/extraction.ts` is the queue. `extractionTurns` is the one instance, at module scope, because the memory being bounded is the process's: a limit per tool registration or per session would multiply by the number of registrations or sessions.

The time budget of an extraction starts with its worker, not with its wait. A page that waited ten seconds for a turn still has its whole budget, so a queue does not turn into fallbacks to raw HTML. What bounds the wait is the caller's signal: the tool-call budget (`fetchTimeoutMs`, 30 seconds by default) covers the download, the wait and the extraction together, and a call that aborts while it waits leaves the line without starting a worker.

A turn passes directly from the run that ends to the one that has waited longest. It is never free in between, so a call that arrives at that moment cannot overtake the line.

Four is a constant, not a config key. It extracts a batch of ordinary pages side by side (half a second to a few seconds each) and puts the worst case at four workers' worth of memory. Measured with the limit in place, the same ten documents took the process to 2.5 GB, and thirty of them to the same 2.5 GB.

## Alternatives considered

- **Lower per-worker limits and no limit on their number.** A lower limit fails real documents sooner and still multiplies by an open number.
- **A limit per session.** It bounds what one session costs, not what the host pays: the number of sessions is not bounded.
- **Marking `web_fetch` as not concurrency-safe.** The registry would run a turn's fetches one after another, downloads included, which is where parallel calls save the most time, and it would not bound calls from different sessions.
- **A config key for the number.** No deployment has asked for one, and the number an operator already controls, `fetchExtractMemoryMb`, scales the worst case directly.
- **Refusing instead of queueing.** An error such as "too many extractions" makes the model retry by hand what the queue does for it.
- **A pool of warm workers.** It would bound concurrency as a side effect and reuse a thread between documents, which gives up the fresh worker per document that keeps the limits and the kill simple.

## Consequences

- The memory extraction takes from the host is bounded by four workers, whatever the number of sessions and parallel calls: 2.4 GB over the baseline at the default limit for documents built to exhaust it, against 5.5 GB for ten of them before.
- A batch of more than four fetches is extracted four at a time; the downloads still run in parallel. Ordinary pages take 0.5 to 5 seconds each, so a batch of ten finishes in three rounds.
- The line is shared by every session of the process, in order of arrival. A session that sends many slow documents delays the others' extractions by up to the extraction budget per round, and a call whose download, wait and extraction together exceed `fetchTimeoutMs` fails with the tool-call timeout.
- A fetched PDF waits with its bytes in memory: up to `maxPdfBytes` (20 MB) for each waiting call.
- The whole-page fallback of an HTML page takes a new turn at the back of the line.
