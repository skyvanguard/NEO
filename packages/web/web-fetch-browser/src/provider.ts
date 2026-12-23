/**
 * The `browser` fetch provider: a `WebFetchProvider` that has a headless browser in an isolated
 * container load the URL and returns the page's HTML after its scripts ran. This module is the
 * part that runs in the NEO process. It applies the URL checks of `@neo/web-fetch-http` before it
 * asks, talks to the render service over a Unix domain socket, and checks the URL the page ended
 * on before it returns. It opens no network connection of its own.
 *
 * @module @neo/web-fetch-browser/provider
 */

import { lstatSync } from 'node:fs'
import { deadline, timeoutOf } from '@neo/timeout'
import { WebError } from '@neo/web'
import type { WebFetchProvider, WebFetchRequest, WebFetchResult } from '@neo/web'
import { assertPublicHost, staysOnSameHost, validateFetchUrl } from '@neo/web-fetch-http'
import { requestRender } from './render-client.ts'

/** The id this provider registers under in the fetch registry of `ctx.web`. */
export const BROWSER_FETCH_PROVIDER_ID = 'browser'

/** Code of this provider's own deadline. */
const BROWSER_FETCH_TIMEOUT = 'WEB_FETCH_TIMEOUT'

/**
 * Time (ms) of the provider's budget kept for the service's reply to arrive once the render's
 * own budget is spent: closing the page's context and sending up to the size cap over the socket.
 * A 1.4 MB document arrived 26 ms after its render ended, on the reference host under load.
 */
export const RENDER_REPLY_ALLOWANCE_MS = 500

/**
 * The shortest render budget (ms) worth sending; with less left, the fetch has timed out. The
 * smallest page takes 0.6 s to render, most of it the half second without requests that the
 * renderer waits for.
 */
export const MIN_RENDER_BUDGET_MS = 1_000

/** The provider's configuration, resolved. */
export interface BrowserFetchLimits {
  /** Absolute path of the render service's Unix domain socket. */
  readonly socketPath: string
  /** The provider's whole budget (ms): the address check, the render and the reply. */
  readonly timeoutMs: number
  /** Most bytes of HTML read from the service. */
  readonly maxResponseBytes: number
  /** Maximum accepted length of the request URL and of the URL the page ended on. */
  readonly maxUrlLength: number
}

/** Renders a URL in the isolated browser and returns the resulting document. */
export class BrowserFetchProvider implements WebFetchProvider {
  readonly id = BROWSER_FETCH_PROVIDER_ID

  /** @param limits - the socket path and the bounds of a fetch. */
  constructor(private readonly limits: BrowserFetchLimits) {}

  /**
   * Whether the render service's socket is there. A file check with no connection: the service
   * being down, or never installed, makes the provider unavailable rather than slow.
   *
   * @returns true when `socketPath` is a socket; a symbolic link to one does not count.
   */
  available(): boolean {
    try {
      return lstatSync(this.limits.socketPath).isSocket()
    } catch {
      // No such file, or a directory this process may not read: no service to talk to.
      return false
    }
  }

  /**
   * Render one URL.
   *
   * @param request - the URL to load.
   * @param signal - the caller's cancellation.
   * @returns the page's final URL, the status of its main document, and its HTML.
   * @throws WebError `WEB_INVALID_URL` or `WEB_BLOCKED_URL` for a URL that is not fetched,
   *   `WEB_REDIRECT_BLOCKED` when the page ended on another host, `WEB_FETCH_TIMEOUT` when the
   *   budget elapsed, `WEB_ABORTED` on the caller's cancellation, `WEB_PROVIDER_ERROR` otherwise.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    const { socketPath, timeoutMs, maxResponseBytes, maxUrlLength } = this.limits
    const url = validateFetchUrl(request.url, maxUrlLength)
    const startedAt = performance.now()
    using budget = deadline(signal, timeoutMs, BROWSER_FETCH_TIMEOUT)
    try {
      // The egress proxy is what keeps the browser off private addresses, for this URL and for
      // every request the page makes. This check refuses the obvious case before a browser is used.
      await assertPublicHost(url, budget.signal)
      const renderMs = Math.floor(timeoutMs - (performance.now() - startedAt) - RENDER_REPLY_ALLOWANCE_MS)
      if (renderMs < MIN_RENDER_BUDGET_MS) throw new WebError(`web fetch timed out after ${timeoutMs}ms`, 'WEB_FETCH_TIMEOUT')
      const rendered = await requestRender(socketPath, { url: url.href, timeoutMs: renderMs }, maxResponseBytes, budget.signal)
      const finalUrl = validateFetchUrl(rendered.url, maxUrlLength)
      if (!staysOnSameHost(finalUrl, url)) {
        throw new WebError(`cross-origin redirect to ${finalUrl.origin} is not followed automatically; retry against that URL directly`, 'WEB_REDIRECT_BLOCKED')
      }
      return { url: finalUrl.href, statusCode: rendered.statusCode, body: { kind: 'html', content: rendered.html }, truncated: rendered.truncated }
    } catch (error: unknown) {
      if (timeoutOf(budget.signal, BROWSER_FETCH_TIMEOUT) !== undefined) {
        throw new WebError(`web fetch timed out after ${timeoutMs}ms`, 'WEB_FETCH_TIMEOUT', { cause: error })
      }
      if (budget.signal.aborted) throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: error })
      throw error
    }
  }
}
