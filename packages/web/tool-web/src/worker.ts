/**
 * Entry of the extraction worker thread: receives one {@link ExtractionTask} as `workerData`, posts
 * the reply to it, and exits. The host (extraction.ts) owns the time budget, the memory limit and
 * the kill; this file only runs the pure extraction (extract.ts for a page, pdf.ts for a PDF).
 *
 * Erasable-only TypeScript whose imports are Node built-ins, relative `.ts` modules and the
 * extraction libraries: the unbuilt worker is loaded by path through Node's type stripping, and a
 * fresh checkout has no built workspace package to import.
 * @module @neo/tool-web/worker
 */

import { parentPort, workerData } from 'node:worker_threads'
import { boundedPage, boundedPdf } from './bounds.ts'
import { extractArticle, extractPage } from './extract.ts'
import { extractPdf } from './pdf.ts'
import type { ExtractionReply, ExtractionTask, PdfReply } from './protocol.ts'

/**
 * A thread that parses untrusted pages has no business on the network. Removing the globals a
 * library could reach it through turns any such call into a failure the extraction falls back
 * from. This narrows what a library does by accident; it is not a sandbox.
 */
for (const name of ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest']) Reflect.deleteProperty(globalThis, name)

/** Run one task to its reply, held to the length the host asked for. */
async function run(task: ExtractionTask): Promise<ExtractionReply | PdfReply> {
  // No default arm: a new task kind stops this function compiling until it is handled here.
  switch (task.kind) {
    case 'article':
      return boundedPage(await extractArticle(task.html, task.url), task.maxChars)
    case 'page':
      return boundedPage(extractPage(task.html), task.maxChars)
    case 'pdf':
      return boundedPdf(await extractPdf(task.data, task.maxPages, task.softBudgetMs), task.maxChars)
  }
}

if (parentPort === null) throw new Error('the extraction worker must be started as a worker thread')
const port = parentPort
// A rejection here is a defect, not a document that failed to convert: left unhandled it reaches the
// host as the worker's `error` event, which the host treats like any other worker death.
void run(workerData as ExtractionTask).then((reply) => { port.postMessage(reply) })
