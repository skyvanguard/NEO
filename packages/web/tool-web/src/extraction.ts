/**
 * Host side of extraction: runs one {@link ExtractionTask} in a worker thread under a time budget
 * and a memory limit, and kills the thread when either is exceeded or the caller aborts. Extraction
 * is CPU-bound for seconds on a large page or a long PDF (a 2 MB article takes about four), so it
 * never runs on the thread that serves every other session.
 * @module @neo/tool-web/extraction
 */

import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { ExtractionTask, ReplyTo } from './protocol.ts'

/**
 * The worker entry beside this module: `worker.ts` when running from source (Node strips its
 * types), the bundled `worker.cjs` when running from the built library.
 */
/* v8 ignore next -- the built arm runs only from lib/index.js, which tests/built-lib.e2e.ts covers in plain Node. */
const WORKER_PATH = fileURLToPath(new URL(new URL(import.meta.url).pathname.endsWith('.ts') ? './worker.ts' : './worker.cjs', import.meta.url))

/** The resources one extraction may use before its worker is killed. */
export interface ExtractionLimits {
  /** Wall-clock budget in milliseconds, worker start-up included. */
  readonly timeoutMs: number
  /**
   * Memory limit in MiB, applied twice: to the worker's old-generation heap, and to the memory it
   * holds outside the heap. Exceeding either kills the worker.
   */
  readonly memoryMb: number
}

/**
 * How often the host reads the memory a worker holds outside its heap. A parser that doubles a
 * buffer can pass the limit by one doubling before the next reading ends it.
 */
const MEMORY_WATCH_INTERVAL_MS = 100

const BYTES_PER_MIB = 1024 * 1024

/**
 * Bytes a worker holds outside its JavaScript heap: typed arrays, which is where the decoded
 * streams of a PDF live and which the heap limit does not count. The reading interrupts the
 * worker, so one that is busy in synchronous code still answers.
 *
 * @param worker - the thread to read.
 * @returns the byte count; `0` for a worker that has ended.
 */
export async function memoryOutsideHeap(worker: Worker): Promise<number> {
  try {
    return (await worker.getHeapStatistics()).external_memory
  } catch {
    // The only rejection is ERR_WORKER_NOT_RUNNING: the thread has ended, and its memory with it.
    return 0
  }
}

/**
 * A worker that ended without a reply: it ran out of time, ran out of memory, or crashed. The
 * document, not the caller, is the cause, so the caller can fall back to another way of reading it.
 */
export class ExtractionFailure extends Error {}

/**
 * Run one task in a fresh worker thread started from `entry`. The worker gets an empty environment
 * and no inherited flags, and its thread has ended by the time this settles, whatever the outcome:
 * a caller that aborts or runs out of budget leaves no parse running behind it.
 *
 * @param entry - filesystem path of the worker entry module.
 * @param task - what to extract; copied to the worker as its `workerData`.
 * @param limits - the time budget and memory limit that end a runaway extraction.
 * @param signal - the caller's cancellation; aborting it kills the worker mid-parse.
 * @returns the first message the worker posts.
 * @throws ExtractionFailure when the worker times out, exceeds its memory limit, or dies; the
 *   signal's reason when the caller aborts.
 */
export function runWorker<Task extends ExtractionTask>(
  entry: string,
  task: Task,
  limits: ExtractionLimits,
  signal: AbortSignal,
): Promise<ReplyTo<Task>> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason as Error)
      return
    }
    const worker = new Worker(entry, {
      workerData: task,
      // Nothing of the host's environment or flags reaches the thread that parses the page.
      env: {},
      execArgv: [],
      // Captured and discarded: a library's console output must not land on the host's stdout.
      stdout: true,
      stderr: true,
      resourceLimits: { maxOldGenerationSizeMb: limits.memoryMb },
    })
    worker.stdout.resume()
    worker.stderr.resume()

    let settled = false
    const settle = (outcome: () => void): void => {
      // The first event decides. The `exit` that follows the termination below finds this settled.
      if (settled) return
      settled = true
      clearTimeout(timer)
      clearInterval(memoryWatch)
      signal.removeEventListener('abort', onAbort)
      // `terminate()` interrupts running JavaScript and resolves once the thread is gone; it does not reject.
      void worker.terminate().then(outcome)
    }
    const timer = setTimeout(() => {
      settle(() => { reject(new ExtractionFailure(`extraction exceeded its ${limits.timeoutMs} ms budget`)) })
    }, limits.timeoutMs)
    // The heap limit above is V8's own. What the worker holds outside the heap is read from here.
    const memoryLimitBytes = limits.memoryMb * BYTES_PER_MIB
    const memoryWatch = setInterval(() => {
      void memoryOutsideHeap(worker).then((bytes) => {
        if (bytes > memoryLimitBytes) {
          settle(() => { reject(new ExtractionFailure(`extraction exceeded its ${limits.memoryMb} MiB memory limit`)) })
        }
      })
    }, MEMORY_WATCH_INTERVAL_MS)
    const onAbort = (): void => {
      settle(() => { reject(signal.reason as Error) })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    worker.once('message', (reply: ReplyTo<Task>) => {
      settle(() => { resolve(reply) })
    })
    worker.once('error', (error: Error) => {
      settle(() => { reject(new ExtractionFailure(`extraction failed: ${error.message}`, { cause: error })) })
    })
    worker.once('exit', (code) => {
      settle(() => { reject(new ExtractionFailure(`the extraction worker exited with code ${code} before replying`)) })
    })
  })
}

/**
 * Run one extraction task in the package's own worker (see worker.ts).
 *
 * @param task - what to extract.
 * @param limits - the time budget and memory limit.
 * @param signal - the caller's cancellation.
 * @returns the worker's reply.
 * @throws as {@link runWorker}.
 */
export function runExtraction<Task extends ExtractionTask>(
  task: Task,
  limits: ExtractionLimits,
  signal: AbortSignal,
): Promise<ReplyTo<Task>> {
  return runWorker(WORKER_PATH, task, limits, signal)
}
