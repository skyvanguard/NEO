import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { describe, expect, it, vi } from 'vitest'
import { ConcurrencyLimit, ExtractionFailure, extractionTurns, memoryOutsideHeap, runExtraction, runWorker } from '../src/extraction.ts'
import type { ExtractionLimits } from '../src/extraction.ts'
import type { PageTask } from '../src/protocol.ts'
import { buildPdf } from './pdf-fixture.ts'

/**
 * Real worker threads throughout. The package's own entry (`src/worker.ts`, loaded through Node's
 * type stripping) proves the production path; the small fixture entries make each way a worker can
 * end without a reply happen on demand.
 */

const LIMITS: ExtractionLimits = { timeoutMs: 20_000, memoryMb: 256 }
const NO_CUT = 1_000_000
const TASK: PageTask = { kind: 'page', html: '<p>x</p>', maxChars: NO_CUT }
const article = readFileSync(new URL('./fixtures/article.html', import.meta.url), 'utf8')
const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/workers/${name}.mjs`, import.meta.url))
const live = (): AbortSignal => new AbortController().signal

describe('the extraction worker, from source', () => {
  it('extracts the main content and the metadata of an article', async () => {
    const reply = await runExtraction({ kind: 'article', html: article, url: 'https://harbour.test/tides', maxChars: NO_CUT }, LIMITS, live())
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
    const reply = await runExtraction({ kind: 'page', html: article, maxChars: NO_CUT }, LIMITS, live())
    // No metadata: the whole-page conversion selects nothing and reads nothing about the page.
    expect(Object.keys(reply)).toEqual(['markdown'])
    expect(reply.markdown).toContain('Popular posts')
    expect(reply.markdown).toContain('# How tides work')
  })

  it('replies without markdown for a page nested too deeply to convert', async () => {
    const reply = await runExtraction({ kind: 'article', html: '<div>'.repeat(5_000), url: 'https://deep.test/', maxChars: NO_CUT }, LIMITS, live())
    expect(reply).toEqual({})
  })

  it('reads the text of a PDF, page by page', async () => {
    const data = buildPdf({ pages: [['First page.'], ['Second page.']], title: 'Two pages' })
    const reply = await runExtraction({ kind: 'pdf', data, maxPages: 10, softBudgetMs: 60_000, maxChars: NO_CUT }, LIMITS, live())
    expect(reply).toEqual({ text: '[Page 1 of 2]\n\nFirst page.\n\n[Page 2 of 2]\n\nSecond page.', pages: 2, pagesRead: 2, title: 'Two pages' })
    // The task was copied into the worker: the caller's bytes are still its own.
    expect(data.byteLength).toBeGreaterThan(0)
  })

  it('replies with no more text than the task allows, and marks what it cut', async () => {
    const page = await runExtraction({ kind: 'page', html: `<p>${'word '.repeat(200)}</p>`, maxChars: 14 }, LIMITS, live())
    expect(page).toEqual({ markdown: 'word word word', cut: true })
    const main = await runExtraction({ kind: 'article', html: article, url: 'https://harbour.test/tides', maxChars: 30 }, LIMITS, live())
    expect(main.markdown).toHaveLength(30)
    expect(main).toMatchObject({ title: 'How tides work', cut: true })
    const data = buildPdf({ pages: [['First page.'], ['Second page.']] })
    const pdf = await runExtraction({ kind: 'pdf', data, maxPages: 10, softBudgetMs: 60_000, maxChars: 13 }, LIMITS, live())
    expect(pdf).toEqual({ text: '[Page 1 of 2]', pages: 2, pagesRead: 2, cut: true })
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

  it('quotes no more than 200 characters of what the worker threw, and keeps the whole error as the cause', async () => {
    const failure = await runWorker(fixture('throw-long'), TASK, LIMITS, live()).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ExtractionFailure)
    expect((failure as Error).message).toBe(`extraction failed: ${'x'.repeat(200)}`)
    expect(((failure as Error).cause as Error).message).toHaveLength(5_000)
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

/** A piece of work the test settles by hand. */
interface HeldWork {
  readonly start: () => Promise<string>
  readonly started: () => boolean
  readonly end: (value: string) => void
  readonly fail: (reason: Error) => void
}

function heldWork(): HeldWork {
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  let hasStarted = false
  return {
    start: () => {
      hasStarted = true
      return promise
    },
    started: () => hasStarted,
    end: resolve,
    fail: reject,
  }
}

describe('the limit on work that runs at once', () => {
  it('starts as much work as it has turns, and the next in line each time one ends', async () => {
    const limit = new ConcurrencyLimit(2)
    const [first, second, third, fourth] = [heldWork(), heldWork(), heldWork(), heldWork()]
    const runs = [first, second, third, fourth].map(work => limit.run(live(), work.start))
    expect([first, second, third, fourth].map(work => work.started())).toEqual([true, true, false, false])

    second.end('second')
    await expect(runs[1]).resolves.toBe('second')
    expect([third.started(), fourth.started()]).toEqual([true, false])

    first.end('first')
    await expect(runs[0]).resolves.toBe('first')
    expect(fourth.started()).toBe(true)

    third.end('third')
    fourth.end('fourth')
    await expect(Promise.all(runs)).resolves.toEqual(['first', 'second', 'third', 'fourth'])
  })

  it('passes the turn on when the work fails', async () => {
    const limit = new ConcurrencyLimit(1)
    const [failing, next] = [heldWork(), heldWork()]
    const failed = limit.run(live(), failing.start)
    const after = limit.run(live(), next.start)
    failing.fail(new Error('the worker died'))
    await expect(failed).rejects.toThrow('the worker died')
    expect(next.started()).toBe(true)
    next.end('next')
    await expect(after).resolves.toBe('next')
  })

  it('lets a caller that aborts while waiting leave the line: its work never starts and the one behind it gets the turn', async () => {
    const limit = new ConcurrencyLimit(1)
    const [running, abandoned, behind] = [heldWork(), heldWork(), heldWork()]
    const controller = new AbortController()
    const reason = new Error('the call timed out while it waited')
    const first = limit.run(live(), running.start)
    const second = limit.run(controller.signal, abandoned.start)
    const third = limit.run(live(), behind.start)
    controller.abort(reason)
    await expect(second).rejects.toBe(reason)

    running.end('done')
    await expect(first).resolves.toBe('done')
    expect(abandoned.started()).toBe(false)
    expect(behind.started()).toBe(true)
    behind.end('behind')
    await expect(third).resolves.toBe('behind')
  })

  it('ignores an abort that comes after the turn was taken: the work runs on and the line behind it is intact', async () => {
    const limit = new ConcurrencyLimit(1)
    const [running, waited, behind] = [heldWork(), heldWork(), heldWork()]
    const controller = new AbortController()
    const first = limit.run(live(), running.start)
    const second = limit.run(controller.signal, waited.start)
    const third = limit.run(live(), behind.start)
    running.end('done')
    await expect(first).resolves.toBe('done')
    expect(waited.started()).toBe(true)

    // Its place in line is already spent: were it still listening, this abort would drop the last waiter instead.
    controller.abort(new Error('aborted while it runs'))
    waited.end('ran on')
    await expect(second).resolves.toBe('ran on')
    expect(behind.started()).toBe(true)
    behind.end('behind')
    await expect(third).resolves.toBe('behind')
  })

  it('starts nothing for a caller that has already aborted, and spends no turn on it', async () => {
    const limit = new ConcurrencyLimit(1)
    const [refused, next] = [heldWork(), heldWork()]
    const reason = new Error('aborted before asking')
    await expect(limit.run(AbortSignal.abort(reason), refused.start)).rejects.toBe(reason)
    expect(refused.started()).toBe(false)
    const run = limit.run(live(), next.start)
    expect(next.started()).toBe(true)
    next.end('next')
    await expect(run).resolves.toBe('next')
  })

  it('makes an extraction wait for one of the process\'s turns, in line with the others', async () => {
    // Every turn is taken. The extraction queues, and a piece of work queued after it stays behind it:
    // were the extraction not in the line, the first turn freed would start that work instead.
    const holders = [heldWork(), heldWork(), heldWork(), heldWork()]
    const held = holders.map(work => extractionTurns.run(live(), work.start))
    expect(holders.every(work => work.started())).toBe(true)
    const extraction = runExtraction(TASK, LIMITS, live())
    const behind = heldWork()
    const last = extractionTurns.run(live(), behind.start)

    holders[0]?.end('freed')
    await expect(held[0]).resolves.toBe('freed')
    expect(behind.started()).toBe(false)
    await expect(extraction).resolves.toEqual({ markdown: 'x' })
    expect(behind.started()).toBe(true)

    behind.end('last')
    for (const work of holders.slice(1)) work.end('freed')
    await expect(Promise.all([...held, last])).resolves.toHaveLength(5)
  })

  it('reads more pages at once than there are turns, each to its own reply', async () => {
    const pages = Array.from({ length: 6 }, (_, index): PageTask => ({ kind: 'page', html: `<p>page ${index}</p>`, maxChars: NO_CUT }))
    const replies = await Promise.all(pages.map(task => runExtraction(task, LIMITS, live())))
    expect(replies.map(reply => reply.markdown)).toEqual(['page 0', 'page 1', 'page 2', 'page 3', 'page 4', 'page 5'])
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
    const add = vi.spyOn(controller.signal, 'addEventListener')
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    await runWorker(fixture('noisy'), TASK, LIMITS, controller.signal)
    // The listener it added is the one it removed: a signal that outlives many runs keeps none of them.
    expect(add).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith('abort', add.mock.calls[0]?.[1])
  })
})
