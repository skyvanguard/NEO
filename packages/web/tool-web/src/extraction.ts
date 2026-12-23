/**
 * Host side of page extraction: runs one {@link ExtractionTask} in a worker thread under a time
 * budget and a heap limit, and kills the thread when either is exceeded or the caller aborts.
 * Extraction is CPU-bound for seconds on a large page (a 2 MB article takes about four), so it
 * never runs on the thread that serves every other session.
 * @module @neo/tool-web/extraction
 */

import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import type { ExtractionReply, ExtractionTask } from './protocol.ts'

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
  /** The worker's old-generation heap limit in MiB; exceeding it kills the worker. */
  readonly memoryMb: number
}

/**
 * A worker that ended without a reply: it ran out of time, ran out of heap, or crashed. The page,
 * not the caller, is the cause, so the caller falls back instead of failing the fetch.
 */
export class ExtractionFailure extends Error {}

/**
 * Run one task in a fresh worker thread started from `entry`. The worker gets an empty environment
 * and no inherited flags, and its thread has ended by the time this settles, whatever the outcome:
 * a caller that aborts or runs out of budget leaves no parse running behind it.
 *
 * @param entry - filesystem path of the worker entry module.
 * @param task - what to extract; copied to the worker as its `workerData`.
 * @param limits - the time budget and heap limit that end a runaway extraction.
 * @param signal - the caller's cancellation; aborting it kills the worker mid-parse.
 * @returns the first message the worker posts.
 * @throws ExtractionFailure when the worker times out, exhausts its heap, or dies; the signal's
 *   reason when the caller aborts.
 */
export function runWorker(entry: string, task: ExtractionTask, limits: ExtractionLimits, signal: AbortSignal): Promise<ExtractionReply> {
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
      signal.removeEventListener('abort', onAbort)
      // `terminate()` interrupts running JavaScript and resolves once the thread is gone; it does not reject.
      void worker.terminate().then(outcome)
    }
    const timer = setTimeout(() => {
      settle(() => { reject(new ExtractionFailure(`page extraction exceeded its ${limits.timeoutMs} ms budget`)) })
    }, limits.timeoutMs)
    const onAbort = (): void => {
      settle(() => { reject(signal.reason as Error) })
    }
    signal.addEventListener('abort', onAbort, { once: true })
    worker.once('message', (reply: ExtractionReply) => {
      settle(() => { resolve(reply) })
    })
    worker.once('error', (error: Error) => {
      settle(() => { reject(new ExtractionFailure(`page extraction failed: ${error.message}`, { cause: error })) })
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
 * @param limits - the time budget and heap limit.
 * @param signal - the caller's cancellation.
 * @returns the worker's reply.
 * @throws as {@link runWorker}.
 */
export function runExtraction(task: ExtractionTask, limits: ExtractionLimits, signal: AbortSignal): Promise<ExtractionReply> {
  return runWorker(WORKER_PATH, task, limits, signal)
}
