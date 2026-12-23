import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { describe, expect, it, vi } from 'vitest'
import { ExtractionFailure, memoryOutsideHeap, runExtraction, runWorker } from '../src/extraction.ts'
import type { ExtractionLimits } from '../src/extraction.ts'
import type { PageTask } from '../src/protocol.ts'
import { buildPdf } from './pdf-fixture.ts'

/**
 * Real worker threads throughout. The package's own entry (`src/worker.ts`, loaded through Node's
 * type stripping) proves the production path; the small fixture entries make each way a worker can
 * end without a reply happen on demand.
 */

const LIMITS: ExtractionLimits = { timeoutMs: 20_000, memoryMb: 256 }
const TASK: PageTask = { kind: 'page', html: '<p>x</p>' }
const article = readFileSync(new URL('./fixtures/article.html', import.meta.url), 'utf8')
const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/workers/${name}.mjs`, import.meta.url))
const live = (): AbortSignal => new AbortController().signal

describe('the extraction worker, from source', () => {
  it('extracts the main content and the metadata of an article', async () => {
    const reply = await runExtraction({ kind: 'article', html: article, url: 'https://harbour.test/tides' }, LIMITS, live())
    expect(reply.title).toBe('How tides work')
    expect(reply.author).toBe('Ada Marsh')
    expect(reply.site).toBe('Harbour Notes')
    expect(reply.published).toBe('2024-03-09T08:00:00Z')
    expect(reply.wordCount).toBeGreaterThan(150)
    expect(reply.markdown).toContain('## Spring and neap tides')
    expect(reply.markdown).toContain('[tide tables](https://harbour.test/tables)')
    expect(reply.markdown).toContain('| Phase | Tide |')
    // The page chrome is not part of the main content.
    expect(reply.markdown).not.toContain('Popular posts')
    expect(reply.markdown).not.toContain('Subscribe to the newsletter')
  })

  it('converts a whole page when asked for no main-content selection', async () => {
    const reply = await runExtraction({ kind: 'page', html: article }, LIMITS, live())
    // No metadata: the whole-page conversion selects nothing and reads nothing about the page.
    expect(Object.keys(reply)).toEqual(['markdown'])
    expect(reply.markdown).toContain('Popular posts')
    expect(reply.markdown).toContain('# How tides work')
  })

  it('replies without markdown for a page nested too deeply to convert', async () => {
    const reply = await runExtraction({ kind: 'article', html: '<div>'.repeat(5_000), url: 'https://deep.test/' }, LIMITS, live())
    expect(reply).toEqual({})
  })

  it('reads the text of a PDF, page by page', async () => {
    const data = buildPdf({ pages: [['First page.'], ['Second page.']], title: 'Two pages' })
    const reply = await runExtraction({ kind: 'pdf', data, maxPages: 10, softBudgetMs: 60_000 }, LIMITS, live())
    expect(reply).toEqual({ text: '[Page 1 of 2]\n\nFirst page.\n\n[Page 2 of 2]\n\nSecond page.', pages: 2, pagesRead: 2, title: 'Two pages' })
    // The task was copied into the worker: the caller's bytes are still its own.
    expect(data.byteLength).toBeGreaterThan(0)
  })

  it('has no network globals inside the worker', async () => {
    // A page cannot make the worker run code, so the entry is checked from a second entry that
    // imports it for its side effect and then reports what is left on globalThis.
    const reply = await runWorker(fixture('probe-globals'), TASK, LIMITS, live())
    expect(reply.markdown).toBe('fetch:undefined WebSocket:undefined EventSource:undefined XMLHttpRequest:undefined')
  })
})

describe('a worker that ends without a reply', () => {
  it('fails when the time budget runs out, and has ended the thread by then', async () => {
    const started = Date.now()
    await expect(runWorker(fixture('spin'), TASK, { ...LIMITS, timeoutMs: 300 }, live()))
      .rejects.toThrow(new ExtractionFailure('extraction exceeded its 300 ms budget'))
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it('fails when the worker exhausts its heap limit', async () => {
    const failure = await runWorker(fixture('exhaust-heap'), TASK, { ...LIMITS, memoryMb: 16 }, live()).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ExtractionFailure)
    expect((failure as Error).message).toMatch(/^extraction failed: .*memory limit/)
    expect(((failure as Error).cause as { code?: string }).code).toBe('ERR_WORKER_OUT_OF_MEMORY')
  })

  it('fails when the worker holds more memory outside its heap than the limit, which the heap limit does not see', async () => {
    const started = Date.now()
    await expect(runWorker(fixture('exhaust-external'), TASK, { ...LIMITS, memoryMb: 32 }, live()))
      .rejects.toThrow(new ExtractionFailure('extraction exceeded its 32 MiB memory limit'))
    // Ended by the memory reading, long before the 20-second time budget.
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it('fails when the worker throws', async () => {
    await expect(runWorker(fixture('throw'), TASK, LIMITS, live())).rejects.toThrow(new ExtractionFailure('extraction failed: boom'))
  })

  it('fails when the worker exits cleanly before replying', async () => {
    await expect(runWorker(fixture('exit'), TASK, LIMITS, live()))
      .rejects.toThrow(new ExtractionFailure('the extraction worker exited with code 0 before replying'))
  })
})

describe('the memory a worker holds outside its heap', () => {
  it('is read from a worker busy in synchronous code, and is zero once the worker has ended', async () => {
    const eightMib = 8 * 1024 * 1024
    const worker = new Worker(`globalThis.held = new Uint8Array(${eightMib}).fill(1); for (;;) {}`, { eval: true })
    await vi.waitFor(async () => { expect(await memoryOutsideHeap(worker)).toBeGreaterThanOrEqual(eightMib) }, { timeout: 10_000 })
    await worker.terminate()
    expect(await memoryOutsideHeap(worker)).toBe(0)
  })
})

describe('cancellation', () => {
  it('kills a worker stuck in synchronous code when the caller aborts', async () => {
    const controller = new AbortController()
    const reason = new Error('the turn was cancelled')
    const pending = runWorker(fixture('spin'), TASK, LIMITS, controller.signal)
    setTimeout(() => { controller.abort(reason) }, 200)
    const started = Date.now()
    await expect(pending).rejects.toBe(reason)
    expect(Date.now() - started).toBeLessThan(10_000)
  })

  it('starts no worker for a caller that has already aborted', async () => {
    const reason = new Error('aborted before the fetch returned')
    // The entry does not exist: reaching `new Worker` would fail with a different error.
    await expect(runWorker(fixture('does-not-exist'), TASK, LIMITS, AbortSignal.abort(reason))).rejects.toBe(reason)
  })
})

describe('a reply settles the run', () => {
  it('keeps the reply when the worker fails afterwards', async () => {
    await expect(runWorker(fixture('reply-then-throw'), TASK, LIMITS, live())).resolves.toEqual({ markdown: 'replied first' })
  })

  it('discards what the worker writes to its console', async () => {
    await expect(runWorker(fixture('noisy'), TASK, LIMITS, live())).resolves.toEqual({ markdown: 'quiet reply' })
  })

  it('stops listening to the caller once it has settled', async () => {
    const controller = new AbortController()
    await runWorker(fixture('noisy'), TASK, LIMITS, controller.signal)
    // Aborting after the fact must find no listener left to reject a settled run.
    expect(() => { controller.abort(new Error('late')) }).not.toThrow()
  })
})
