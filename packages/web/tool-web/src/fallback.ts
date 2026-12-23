/**
 * The second reading of a page `web_fetch` could not read: when the first provider's HTML holds
 * next to no readable text and a script that would build it, the same URL is asked of the seam's
 * fallback fetch provider (a browser that runs the script) and its HTML goes through the same
 * extraction. This module owns when that is tried, how much of the tool-call budget it may use,
 * and which of the two readings is kept. The first reading is always kept when the second fails.
 * @module @neo/tool-web/fallback
 */

import { deadline } from '@neo/timeout'
import type { WebFetchRequest, WebFetchResult } from '@neo/web'
import { documentFromFetch } from './document.ts'
import type { DocumentLimits, ExtractionFailureReport, WebDocument, WebFetchFormat } from './document.ts'
import { hasReadableText } from './readable.ts'

/**
 * Statuses with which a site refuses a client it takes for a program, besides answering it with
 * an empty page: 401 and 403 (refused), 429 (too many requests) and 503 (the status of an
 * anti-bot challenge page). Any other status outside 2xx is the answer to the request, which a
 * browser would get too.
 */
const REFUSAL_STATUSES: ReadonlySet<number> = new Set([401, 403, 429, 503])

/** A script element's opening tag: the page has code that may build its text. */
const SCRIPT_TAG = /<script[\s>]/i

/**
 * Time (ms) kept at the end of the tool-call budget, after the second reading's own deadline, to
 * stop what is still running and return the first reading. Ending an extraction worker that was
 * parsing a 4.5 MB page took 7 to 50 ms in seven runs of eight and 315 ms in the eighth, on the
 * reference host under load; the margin is three times that worst run.
 */
export const SECOND_READING_RETURN_MARGIN_MS = 1_000

/**
 * The shortest time (ms) worth giving the fallback provider. The browser provider returned the
 * smallest page that builds its text with a script in 0.6 to 0.9 s on the reference host, and a
 * page of a public site in 0.8 to 3.5 s; with less than about twice the first figure the attempt
 * would mostly end at its deadline, so it is not made.
 */
export const SECOND_READING_MIN_FETCH_MS = 2_000

/** Code of the deadlines this module arms, which tells its own expiry from the caller's cancellation. */
const SECOND_READING_TIMEOUT = 'WEB_SECOND_READING_TIMEOUT'

function isSuccess(statusCode: number): boolean {
  return statusCode >= 200 && statusCode < 300
}

/**
 * Whether a second reading may do better than the first. All of these must hold: the call asked
 * for markdown; the body is HTML and was converted; the status is 2xx or one a site answers a
 * program with; the converted text is next to nothing; and the HTML carries a script. A raw
 * request, a non-HTML body, a page with readable text and a short page without a script are never
 * read again.
 *
 * @param result - the first provider's fetch outcome.
 * @param format - the format the call asked for.
 * @param document - the document extracted from `result`.
 * @returns true when the fallback provider should be asked for the same page.
 */
export function wantsSecondReading(result: WebFetchResult, format: WebFetchFormat, document: WebDocument): boolean {
  if (format !== 'markdown' || result.body.kind !== 'html' || document.kind !== 'markdown') return false
  if (!isSuccess(result.statusCode) && !REFUSAL_STATUSES.has(result.statusCode)) return false
  return !hasReadableText(document.text) && SCRIPT_TAG.test(result.body.content)
}

/**
 * Divide what is left of the tool-call budget between the fallback provider and the extraction of
 * what it returns. The margin comes off first; the extraction of the second page is promised the
 * same budget as the first page's (`extractTimeoutMs`); the provider gets the rest.
 *
 * @param remainingMs - time left of the tool-call budget when the first reading is done.
 * @param extractTimeoutMs - the extraction worker's time budget for one page.
 * @returns the deadline of the whole second reading and of its fetch, both from now; `undefined`
 *   when the fetch would get less than {@link SECOND_READING_MIN_FETCH_MS}.
 */
export function secondReadingBudget(remainingMs: number, extractTimeoutMs: number): { attemptMs: number; fetchMs: number } | undefined {
  const attemptMs = remainingMs - SECOND_READING_RETURN_MARGIN_MS
  const fetchMs = attemptMs - extractTimeoutMs
  return fetchMs >= SECOND_READING_MIN_FETCH_MS ? { attemptMs, fetchMs } : undefined
}

/** The first reading of a page, and what is left to improve on it. */
export interface FirstReading {
  /** The first provider's fetch outcome. */
  readonly result: WebFetchResult
  /** The document extracted from it. */
  readonly document: WebDocument
  /** The format the call asked for. */
  readonly format: WebFetchFormat
  /** Time (ms) left of the tool-call budget now that the first reading is done. */
  readonly remainingMs: number
}

/** What the second reading uses of its host. */
export interface SecondReadingHost {
  /** The seam's fallback fetch; resolves `undefined` when the deployment names no fallback provider. */
  readonly fetchFallback: (request: WebFetchRequest, signal: AbortSignal) => Promise<WebFetchResult | undefined>
  /** The extraction worker's limits. */
  readonly limits: DocumentLimits
  /** Told of each extraction that ended without a reply. */
  readonly reportExtractionFailure: ExtractionFailureReport
  /** Told why a second reading that was started gave nothing, so that the host can log it. */
  readonly reportFailure: (failure: unknown) => void
}

/**
 * Read the page a second time through the fallback provider when {@link wantsSecondReading} says
 * so and the budget allows, and say whether that reading is the better one. Asked at most once per
 * call. The URL asked for is the one the first reading ended on, after its same-host redirects.
 * The second reading replaces the first only when it is a 2xx HTML page that {@link isBetter};
 * every other outcome, a failure of the provider or of the extraction included, keeps the first.
 *
 * @param first - the first reading and the budget left.
 * @param signal - the tool call's signal: the caller's cancellation and the tool-call deadline.
 * @param host - the fallback fetch, the extraction limits and the failure reports.
 * @returns the document of the second reading when it is the better one, else `undefined`.
 * @throws what the provider or the extraction throws once `signal` is aborted: the call is over.
 */
export async function secondReading(first: FirstReading, signal: AbortSignal, host: SecondReadingHost): Promise<WebDocument | undefined> {
  if (!wantsSecondReading(first.result, first.format, first.document)) return undefined
  const budget = secondReadingBudget(first.remainingMs, host.limits.timeoutMs)
  if (budget === undefined) return undefined
  using attempt = deadline(signal, budget.attemptMs, SECOND_READING_TIMEOUT)
  try {
    const result = await fetchWithin(first.result.url, budget.fetchMs, attempt.signal, host)
    if (result === undefined || result.body.kind !== 'html' || !isSuccess(result.statusCode)) return undefined
    const document = await documentFromFetch(result, 'markdown', host.limits, attempt.signal, host.reportExtractionFailure)
    return document.kind === 'markdown' && isBetter(document.text, first) ? document : undefined
  } catch (error: unknown) {
    // The caller's cancellation and the tool-call deadline end the call; anything else is the
    // second reading failing, which leaves the first reading as the result.
    if (signal.aborted) throw error
    host.reportFailure(error)
    return undefined
  }
}

/**
 * Whether the text of a second reading is worth more than the first. It is when it reaches the
 * floor of readable text, which the first did not. Below the floor, more text counts only against
 * a first reading the site served as a page: the few words a site refused a program with say what
 * happened, and the few words of whatever a browser was shown instead do not.
 */
function isBetter(text: string, first: FirstReading): boolean {
  return hasReadableText(text) || (isSuccess(first.result.statusCode) && text.length > first.document.text.length)
}

/**
 * Ask the fallback provider under its own share of the second reading's deadline. The provider is
 * told to stop through the signal; a step of it that cannot be stopped (a name lookup) does not
 * hold the call, because the wait ends with the signal either way.
 */
async function fetchWithin(
  url: string,
  fetchMs: number,
  attempt: AbortSignal,
  host: SecondReadingHost,
): Promise<WebFetchResult | undefined> {
  using fetching = deadline(attempt, fetchMs, SECOND_READING_TIMEOUT)
  const { signal } = fetching
  // Already over (a cancellation that arrived as the first reading ended): the listener below would never run.
  signal.throwIfAborted()
  const ended = Promise.withResolvers<undefined>()
  const onAbort = (): void => { ended.resolve(undefined) }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await Promise.race([host.fetchFallback({ url }, signal), ended.promise])
    // Out of time or cancelled, whatever the provider did with it: the reason is the signal's.
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}
