/**
 * From a fetched response to the full text `web_fetch` reads in parts: which text a body becomes,
 * how HTML extraction degrades when its worker fails, and the short-lived memory of documents
 * that lets a later part be read without fetching and extracting the page again.
 * @module @neo/tool-web/document
 */

import { WebError } from '@neo/web'
import type { WebFetchResult } from '@neo/web'
import { runExtraction } from './extraction.ts'
import type { ExtractionLimits } from './extraction.ts'
import type { ExtractionReply, ExtractionTask, PageMetadata } from './protocol.ts'

/** The `format` argument of `web_fetch`. */
export type WebFetchFormat = 'markdown' | 'raw'

/**
 * What the text of a document is: `markdown` converted from an HTML page, `html` as received, or
 * `text` as received (plain text, JSON, XML and the other non-HTML text types).
 */
export type WebDocumentKind = 'markdown' | 'html' | 'text'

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
  /** True when the download was cut at the provider's size cap, so `text` covers part of the resource. */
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
  const attempts: readonly [ExtractionTask, ExtractionLimits][] = [
    [{ kind: 'article', html, url }, limits],
    [{ kind: 'page', html }, { ...limits, timeoutMs: Math.ceil(limits.timeoutMs * FALLBACK_BUDGET_SHARE) }],
  ]
  for (const [task, budget] of attempts) {
    try {
      return await runExtraction(task, budget, signal)
    } catch (error: unknown) {
      if (signal.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
      // The worker ran out of time or heap, or died: the page is the cause, so try the next way to read it.
    }
  }
  return {}
}

/**
 * Turn a fetch result into the document `web_fetch` reads from. An HTML body becomes markdown
 * unless `format` is `raw` or no conversion is possible; every other body is its text unchanged
 * in either format.
 *
 * @param result - the seam's fetch outcome.
 * @param format - `markdown` to convert HTML, `raw` to keep every body as received.
 * @param limits - the extraction worker's time budget and heap limit.
 * @param signal - the caller's cancellation, which kills a running worker.
 * @returns the full-text document.
 * @throws WebError `WEB_ABORTED` when the caller aborts during extraction.
 */
export async function documentFromFetch(
  result: WebFetchResult,
  format: WebFetchFormat,
  limits: ExtractionLimits,
  signal: AbortSignal,
): Promise<WebDocument> {
  const base = { url: result.url, statusCode: result.statusCode, truncated: result.truncated }
  const body = result.body
  // No default arm: a new body kind stops this function compiling until it is handled here.
  switch (body.kind) {
    case 'text':
      return { ...base, kind: 'text', text: body.content }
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
