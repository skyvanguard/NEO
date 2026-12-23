# Agent Note: the extraction worker's memory limit also covers memory outside the heap

Status: implemented

## Problem

The extraction worker's memory limit was V8's `maxOldGenerationSizeMb` ([the extraction worker](2026-12-23-web-fetch-extraction-worker.md)). That limit counts the JavaScript heap. It does not count typed arrays, whose storage is allocated outside the heap. An HTML page is parsed into heap objects, so the limit held. A PDF is not: PDF.js decodes each compressed stream into a `Uint8Array` that it grows by doubling, and a content stream of repeated bytes compresses about a thousand to one.

Measured on the reference host with [PDF reading](../feature/2026-12-23-web-fetch-reads-pdf.md) in place and only the heap limit: a 1 MB PDF whose single content stream inflates to 1 GB ran for the whole 15-second budget and took the process from 134 MB to 2.3 GB; a 4 MB file inflating to 4 GB reached 2.9 GB. The time budget ended both, and the memory came back when the worker was terminated. On a host with a few gigabytes free, or with several such fetches at once, that is enough to push the harness into swap or the kernel's out-of-memory killer, which takes every session with it.

## Decision

The host reads how much memory the worker holds outside its heap, every 100 ms, and terminates the worker when the reading passes `fetchExtractMemoryMb`: the same number that bounds the heap. The run then fails with `extraction exceeded its 512 MiB memory limit`, like any other way a worker ends without a reply.

The reading is `worker.getHeapStatistics()`, whose `external_memory` field is V8's account of memory held by the isolate outside the heap. Node asks the worker through an interrupt, so the answer comes back while the worker is deep in synchronous code; measured against a worker in a tight loop, each reading returns in under 10 ms. That matters because the decoder that allocates the memory is synchronous, so nothing running inside the worker could watch it.

One key, two applications of it, instead of a second configuration key: an operator thinks of the limit as how much one document may cost, not as two kinds of memory. The default of 512 MiB is far above what a real document needs outside the heap (12 MB at the peak for a 492-page publication, 7 MB for a fifteen-page paper).

With the watch, the same two files are ended after 3.7 seconds with the process at about 740 to 760 MB.

`memoryOutsideHeap()` is exported from the module and returns 0 for a worker that has ended, where Node's method rejects. The watch itself is cleared in the same place as the time budget, so no reading is requested after a run settles.

## Alternatives considered

- **Relying on the time budget alone.** That is what the measurement above shows: bounded in time, not in memory.
- **A watch inside the worker.** A timer in the worker cannot fire while a synchronous decoder runs, and PDF.js yields between operators with microtasks, which do not let timers run either.
- **Watching the process's resident memory from the host.** It cannot tell one worker's memory from another's or from the host's own, so one fetch could be killed for what another session allocated.
- **A child process with an operating-system limit.** A real bound on all memory, at the cost named in the worker note: slower start, a pipe, and a sandbox seam built for shell commands. Still the direction to take if extraction must ever be treated as hostile code.
- **A separate configuration key for memory outside the heap.** More to explain for no case that needs different numbers.
- **Limiting inflated stream size inside the parser.** PDF.js has no such option, and patching a bundled parser is a maintenance cost the watch avoids.

## Consequences

- A document that makes the parser allocate without bound outside the heap is ended within about one polling interval of passing the limit, for HTML and PDF alike.
- The bound is not exact. Between two readings a buffer can double once more, so the process can briefly hold more than the limit: about 740 MB was measured at a 512 MiB limit, the host's own baseline of about 135 MB included.
- The limit is per worker, and each of several fetches at once has its own. [Four workers run at once](2026-12-23-extraction-workers-run-four-at-a-time.md), which is what bounds their sum.
- Every extraction now asks its worker for heap statistics ten times a second: one interrupt and one read of V8's counters each time.
- `worker.getHeapStatistics()` exists from Node 22.16; the repository requires 22.19 or later.
- The worker is still a resource boundary and not a sandbox, as before.
