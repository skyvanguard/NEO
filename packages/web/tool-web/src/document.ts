/**
 * From a fetched response to the full text `web_fetch` reads in parts: which text a body becomes,
 * how HTML extraction degrades when its worker fails, what a PDF that cannot be read turns into,
 * and the short-lived memory of documents that lets a session read a later part without fetching
 * and extracting the page again.
 * @module @neo/tool-web/document
 */

import { WebError } from '@neo/web'
import type { WebFetchResult } from '@neo/web'
import { runExtraction } from './extraction.ts'
import type { ExtractionLimits } from './extraction.ts'
import type { ExtractionReply, PageMetadata, PageTask, PdfTask } from './protocol.ts'

/** The `format` argument of `web_fetch`. */
export type WebFetchFormat = 'markdown' | 'raw'

/**
 * What the text of a document is: `markdown` converted from an HTML page, `html` as received,
 * `text` as received (plain text, JSON, XML and the other non-HTML text types), or `pdf`, the
 * text of a PDF with a line that marks where each page starts.
 */
export type WebDocumentKind = 'markdown' | 'html' | 'text' | 'pdf'

/** The limits of turning one fetched body into text. */
export interface DocumentLimits extends ExtractionLimits {
  /** The most pages read from one PDF. */
  readonly pdfMaxPages: number
}

/** One fetched resource as the full text that `web_fetch` slices. */
export interface WebDocument extends PageMetadata {
  /** The final URL after allowed redirects. */
  readonly url: string
  /** HTTP status code of the fetched response. */
  readonly statusCode: number
  /** What `text` is. */
  readonly kind: WebDocumentKind
  /** The whole text, before slicing. */
  readonly text: string
  /** Pages in the document, for a PDF. */
  readonly pages?: number
  /**
   * True when `text` stops before the resource does: the download was cut at the provider's size
   * cap, a PDF was read up to its page limit, its time budget or a damaged page, or the extracted
   * text was longer than {@link MAX_EXTRACTED_CHARS}.
   */
  readonly truncated: boolean
}

/**
 * Told of each extraction that ended without a reply, so that the host can log it. The model is
 * shown a fallback or an error that blames the document; when the real cause is the deployment (a
 * missing `worker.cjs`, a library that fails to load), this is where an operator sees it.
 */
export type ExtractionFailureReport = (failure: unknown) => void

/**
 * The most characters one extraction replies with. A page's markdown is normally shorter than its
 * HTML, but a page can be built to convert into far more: every line inside N nested block quotes
 * is prefixed N times. The reply is copied into the host's heap, so its length is bounded where
 * it is made. The same number as the cache's capacity, so an extracted document always fits the
 * memory its parts are read from.
 */
const MAX_EXTRACTED_CHARS = 4_000_000

/** The share of the extraction budget the whole-page fallback may use after the main-content attempt fails. */
const FALLBACK_BUDGET_SHARE = 0.5

/**
 * Convert an HTML body to markdown in the worker, degrading rather than failing: main-content
 * extraction first; when its worker times out or dies, the whole-page conversion in a second
 * worker on a shorter budget; when that fails too, the HTML as received.
 *
 * @returns the first reply a worker gave; it has no `markdown` when the page cannot be converted
 *   or both workers failed.
 * @throws WebError `WEB_ABORTED` when the caller aborts while a worker runs or waits its turn.
 */
async function htmlToMarkdown(
  html: string,
  url: string,
  limits: ExtractionLimits,
  signal: AbortSignal,
  report: ExtractionFailureReport,
): Promise<ExtractionReply> {
  const attempts: readonly [PageTask, ExtractionLimits][] = [
    [{ kind: 'article', html, url, maxChars: MAX_EXTRACTED_CHARS }, limits],
    [{ kind: 'page', html, maxChars: MAX_EXTRACTED_CHARS }, { ...limits, timeoutMs: Math.ceil(limits.timeoutMs * FALLBACK_BUDGET_SHARE) }],
  ]
  for (const [task, budget] of attempts) {
    try {
      return await runExtraction(task, budget, signal)
    } catch (error: unknown) {
      if (signal.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
      // The worker ran out of time or memory, or died. The page is the usual cause, so the next way
      // to read it is tried; the report is how a cause on the host's side gets noticed.
      report(error)
    }
  }
  return {}
}

/**
 * The share of the extraction budget a PDF's pages may take. Past it the worker starts no further
 * page and replies with those it has read, which leaves the rest of the budget for the reply to
 * arrive before the host's own deadline discards everything.
 */
const PDF_SOFT_BUDGET_SHARE = 0.6

/** The part of a {@link WebDocument} that reading a PDF decides. */
type PdfText = Pick<WebDocument, 'kind' | 'text' | 'pages' | 'truncated' | 'title' | 'author'>

/**
 * Read the text of a PDF in the worker. There is nothing to fall back to: a PDF that cannot be
 * read has no other text form, so each way of failing becomes an error that says what happened.
 *
 * @returns the text with its page count; `truncated` when the reading stopped before the last
 *   page or the text was cut at {@link MAX_EXTRACTED_CHARS}.
 * @throws WebError `WEB_PDF_UNREADABLE` when the file is damaged or password-protected or its
 *   worker fails; `WEB_PDF_NO_TEXT` when no page read yields any text; `WEB_ABORTED` on abort.
 */
async function pdfToText(
  bytes: Uint8Array,
  limits: DocumentLimits,
  signal: AbortSignal,
  report: ExtractionFailureReport,
): Promise<PdfText> {
  const task: PdfTask = {
    kind: 'pdf',
    data: bytes,
    maxPages: limits.pdfMaxPages,
    softBudgetMs: Math.floor(limits.timeoutMs * PDF_SOFT_BUDGET_SHARE),
    maxChars: MAX_EXTRACTED_CHARS,
  }
  const reply = await runExtraction(task, limits, signal).catch((error: unknown) => {
    if (signal.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
    report(error)
    throw new WebError(`could not read this PDF: ${(error as Error).message}`, 'WEB_PDF_UNREADABLE', { cause: error })
  })
  if ('unreadable' in reply) throw new WebError(`could not read this PDF: ${reply.unreadable}`, 'WEB_PDF_UNREADABLE')
  const { text, pages, pagesRead, cut, ...metadata } = reply
  if (text.length === 0) {
    // Only a whole reading supports a guess about the document; a partial one says what it covers.
    throw new WebError(
      pagesRead < pages
        ? `no text could be read from the first ${pagesRead} of this PDF's ${pages} pages, and the rest were not read: those pages are probably scanned images, which web_fetch does not read`
        : `no text could be read from this PDF (pages read: ${pagesRead} of ${pages}): it is probably a scan, and web_fetch does not read images`,
      'WEB_PDF_NO_TEXT',
    )
  }
  return { ...metadata, kind: 'pdf', text, pages, truncated: pagesRead < pages || cut === true }
}

/**
 * Turn a fetch result into the document `web_fetch` reads from. An HTML body becomes markdown
 * unless `format` is `raw` or no conversion is possible; a PDF becomes its text in either format,
 * because its bytes have no text form to return as received; every other body is its text unchanged.
 *
 * @param result - the seam's fetch outcome.
 * @param format - `markdown` to convert HTML, `raw` to keep an HTML body as received.
 * @param limits - the extraction worker's time budget and memory limit, and the PDF page limit.
 * @param signal - the caller's cancellation, which kills a running worker.
 * @param report - told of each extraction that ended without a reply.
 * @returns the full-text document.
 * @throws WebError `WEB_ABORTED` when the caller aborts during extraction; `WEB_PDF_UNREADABLE`
 *   or `WEB_PDF_NO_TEXT` for a PDF without text to return.
 */
export async function documentFromFetch(
  result: WebFetchResult,
  format: WebFetchFormat,
  limits: DocumentLimits,
  signal: AbortSignal,
  report: ExtractionFailureReport,
): Promise<WebDocument> {
  const base = { url: result.url, statusCode: result.statusCode, truncated: result.truncated }
  const body = result.body
  // No default arm: a new body kind stops this function compiling until it is handled here.
  switch (body.kind) {
    case 'text':
      return { ...base, kind: 'text', text: body.content }
    case 'pdf':
      return { ...base, ...await pdfToText(body.bytes, limits, signal, report) }
    case 'html': {
      if (format === 'raw') return { ...base, kind: 'html', text: body.content }
      const { markdown, cut, ...metadata } = await htmlToMarkdown(body.content, result.url, limits, signal, report)
      if (markdown === undefined) return { ...base, kind: 'html', text: body.content }
      return { ...base, ...metadata, kind: 'markdown', text: markdown, truncated: base.truncated || cut === true }
    }
  }
}

/** How long a document stays readable in parts without a new fetch. */
const CACHE_TTL_MS = 10 * 60_000

/** How many documents are remembered at once. */
const CACHE_MAX_DOCUMENTS = 8

/** Cap on the characters held across all remembered documents (two bytes each in memory). */
const CACHE_MAX_CHARS = 4_000_000

interface CacheEntry {
  readonly document: WebDocument
  readonly expiresAt: number
}

/**
 * A small, short-lived memory of the documents `web_fetch` has just read, so that reading a long
 * page in parts costs one fetch and one extraction instead of one per part, and every part comes
 * from the same snapshot of the page. A document is remembered for the reader that fetched it:
 * one registration serves every session, and a session must not be handed what another one read.
 * Bounded by age, by count and by total size across all readers; the oldest entry is dropped
 * first. Held per tool registration and garbage-collected with it.
 */
export class DocumentCache {
  private readonly entries = new Map<string, CacheEntry>()
  private chars = 0

  /**
   * Look up the document remembered for a request.
   *
   * @param reader - who is reading: the session of the calling agent.
   * @param url - the requested URL, exactly as the model passed it.
   * @param format - the requested format.
   * @returns the document, or `undefined` when this reader has none remembered or it has expired.
   */
  get(reader: string, url: string, format: WebFetchFormat): WebDocument | undefined {
    const key = cacheKey(reader, url, format)
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    if (entry.expiresAt > Date.now()) return entry.document
    this.drop(key, entry)
    return undefined
  }

  /**
   * Remember a document, replacing any earlier one for the same request. A document larger than
   * the whole cache is not remembered; reading it in parts fetches it again.
   *
   * @param reader - who read it: the session of the calling agent.
   * @param url - the requested URL, exactly as the model passed it.
   * @param format - the requested format.
   * @param document - the full-text document to remember.
   */
  set(reader: string, url: string, format: WebFetchFormat, document: WebDocument): void {
    const key = cacheKey(reader, url, format)
    const previous = this.entries.get(key)
    if (previous !== undefined) this.drop(key, previous)
    if (document.text.length > CACHE_MAX_CHARS) return
    this.entries.set(key, { document, expiresAt: Date.now() + CACHE_TTL_MS })
    this.chars += document.text.length
    for (const [oldestKey, oldest] of this.entries) {
      if (this.entries.size <= CACHE_MAX_DOCUMENTS && this.chars <= CACHE_MAX_CHARS) break
      this.drop(oldestKey, oldest)
    }
  }

  private drop(key: string, entry: CacheEntry): void {
    this.entries.delete(key)
    this.chars -= entry.document.text.length
  }
}

/** One cache key per reader, requested URL and format. JSON keeps the three apart whatever characters they hold. */
function cacheKey(reader: string, url: string, format: WebFetchFormat): string {
  return JSON.stringify([reader, format, url])
}
