/**
 * From a fetched response to the full text `web_fetch` reads in parts: which text a body becomes,
 * how HTML extraction degrades when its worker fails, what a PDF that cannot be read turns into,
 * and the short-lived memory of documents that lets a later part be read without fetching and
 * extracting the page again.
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
   * cap, or a PDF was read up to its page limit or time budget.
   */
  readonly truncated: boolean
}

/** The share of the extraction budget the whole-page fallback may use after the main-content attempt fails. */
const FALLBACK_BUDGET_SHARE = 0.5

/**
 * Convert an HTML body to markdown in the worker, degrading rather than failing: main-content
 * extraction first; when its worker times out or dies, the whole-page conversion in a second
 * worker on a shorter budget; when that fails too, the HTML as received.
 *
 * @returns the first reply a worker gave; it has no `markdown` when the page cannot be converted
 *   or both workers failed.
 * @throws WebError `WEB_ABORTED` when the caller aborts while a worker runs.
 */
async function htmlToMarkdown(html: string, url: string, limits: ExtractionLimits, signal: AbortSignal): Promise<ExtractionReply> {
  const attempts: readonly [PageTask, ExtractionLimits][] = [
    [{ kind: 'article', html, url }, limits],
    [{ kind: 'page', html }, { ...limits, timeoutMs: Math.ceil(limits.timeoutMs * FALLBACK_BUDGET_SHARE) }],
  ]
  for (const [task, budget] of attempts) {
    try {
      return await runExtraction(task, budget, signal)
    } catch (error: unknown) {
      if (signal.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
      // The worker ran out of time or memory, or died: the page is the cause, so try the next way to read it.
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
 * @returns the text with its page count; `truncated` when the reading stopped before the last page.
 * @throws WebError `WEB_PDF_UNREADABLE` when the file is damaged or password-protected or its
 *   worker fails; `WEB_PDF_NO_TEXT` when no page read yields any text; `WEB_ABORTED` on abort.
 */
async function pdfToText(bytes: Uint8Array, limits: DocumentLimits, signal: AbortSignal): Promise<PdfText> {
  const task: PdfTask = {
    kind: 'pdf',
    data: bytes,
    maxPages: limits.pdfMaxPages,
    softBudgetMs: Math.floor(limits.timeoutMs * PDF_SOFT_BUDGET_SHARE),
  }
  const reply = await runExtraction(task, limits, signal).catch((error: unknown) => {
    if (signal.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
    throw new WebError(`could not read this PDF: ${(error as Error).message}`, 'WEB_PDF_UNREADABLE', { cause: error })
  })
  if ('unreadable' in reply) throw new WebError(`could not read this PDF: ${reply.unreadable}`, 'WEB_PDF_UNREADABLE')
  const { text, pages, pagesRead, ...metadata } = reply
  if (text.length === 0) {
    throw new WebError(
      `no text could be read from this PDF (pages read: ${pagesRead} of ${pages}): it is probably a scan, and web_fetch does not read images`,
      'WEB_PDF_NO_TEXT',
    )
  }
  return { ...metadata, kind: 'pdf', text, pages, truncated: pagesRead < pages }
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
 * @returns the full-text document.
 * @throws WebError `WEB_ABORTED` when the caller aborts during extraction; `WEB_PDF_UNREADABLE`
 *   or `WEB_PDF_NO_TEXT` for a PDF without text to return.
 */
export async function documentFromFetch(
  result: WebFetchResult,
  format: WebFetchFormat,
  limits: DocumentLimits,
  signal: AbortSignal,
): Promise<WebDocument> {
  const base = { url: result.url, statusCode: result.statusCode, truncated: result.truncated }
  const body = result.body
  // No default arm: a new body kind stops this function compiling until it is handled here.
  switch (body.kind) {
    case 'text':
      return { ...base, kind: 'text', text: body.content }
    case 'pdf':
      return { ...base, ...await pdfToText(body.bytes, limits, signal) }
    case 'html': {
      if (format === 'raw') return { ...base, kind: 'html', text: body.content }
      const { markdown, ...metadata } = await htmlToMarkdown(body.content, result.url, limits, signal)
      if (markdown === undefined) return { ...base, kind: 'html', text: body.content }
      return { ...base, ...metadata, kind: 'markdown', text: markdown }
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
 * from the same snapshot of the page. Bounded by age, by count and by total size; the oldest
 * entry is dropped first. Held per tool registration and garbage-collected with it.
 */
export class DocumentCache {
  private readonly entries = new Map<string, CacheEntry>()
  private chars = 0

  /**
   * Look up the document remembered for a request.
   *
   * @param url - the requested URL, exactly as the model passed it.
   * @param format - the requested format.
   * @returns the document, or `undefined` when none is remembered or it has expired.
   */
  get(url: string, format: WebFetchFormat): WebDocument | undefined {
    const key = cacheKey(url, format)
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
   * @param url - the requested URL, exactly as the model passed it.
   * @param format - the requested format.
   * @param document - the full-text document to remember.
   */
  set(url: string, format: WebFetchFormat, document: WebDocument): void {
    const key = cacheKey(url, format)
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

/** One cache key per requested URL and format; a newline cannot occur in a validated URL. */
function cacheKey(url: string, format: WebFetchFormat): string {
  return `${format}\n${url}`
}
