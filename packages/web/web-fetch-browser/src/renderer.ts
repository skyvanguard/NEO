/**
 * Loads one URL in a headless browser and returns the page's HTML after its scripts ran. Runs in
 * the render service's container, never in the NEO process. Written against the few browser
 * operations it uses ({@link BrowserLike} and the types under it), which Playwright's objects
 * satisfy, so that this module is tested without a browser.
 *
 * Every render gets a browser context of its own, closed when the render ends: no cookie, stored
 * value or cached response passes from one page to the next. Downloads are refused, service workers
 * are blocked, no permission is granted, images, media and fonts are not requested, and a page the
 * page opens is closed. The whole render, from opening the context to reading the HTML, is held
 * to one time budget.
 *
 * @module @neo/web-fetch-browser/renderer
 */

import { PROXY_NAME } from './egress-proxy.ts'
import type { RenderErrorCode } from './render-protocol.ts'

/** A response to a request the page made. */
export interface ResponseLike {
  /** The HTTP status. */
  status(): number
  /** The value of one response header, or `null` when the response has none by that name. */
  headerValue(name: string): Promise<string | null>
  /** The request this answers. */
  request(): RequestLike
  /** The frame that made the request. */
  frame(): unknown
}

/** A request the page made. */
export interface RequestLike {
  /** What the request is for: `document`, `script`, `image`, `media`, `font` and others. */
  resourceType(): string
  /** Whether the request loads a frame's document. */
  isNavigationRequest(): boolean
}

/** A request held before it is sent. */
export interface RouteLike {
  /** The held request. */
  request(): RequestLike
  /** Fail the request without sending it. */
  abort(): Promise<void>
  /** Send the request. */
  continue(): Promise<void>
}

/** One page of a context. */
export interface PageLike {
  /** Navigate and wait for the given load state. Rejects on a network error or when `timeout` elapses. */
  goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<unknown>
  /** Wait until no request has been in flight for half a second. Rejects when `timeout` elapses. */
  waitForLoadState(state: 'networkidle', options: { timeout: number }): Promise<void>
  /** The page's document as HTML, as it is now. */
  content(): Promise<string>
  /** The URL the page is on. */
  url(): string
  /** The page's top frame. */
  mainFrame(): unknown
  /** Listen to the responses the page receives. */
  on(event: 'response', listener: (response: ResponseLike) => void): unknown
  /** Close the page. */
  close(): Promise<void>
}

/** The options a render opens its context with. */
export interface ContextOptions {
  /** Downloads are refused. */
  readonly acceptDownloads: false
  /** Service workers are not registered, so no script outlives the page or answers its requests. */
  readonly serviceWorkers: 'block'
}

/** An isolated browser session: its own cookies, storage and cache. */
export interface ContextLike {
  /** Hold every request matching `pattern` for `handler` to send or fail. */
  route(pattern: string, handler: (route: RouteLike) => void): Promise<unknown>
  /** Open a page. */
  newPage(): Promise<PageLike>
  /** Listen to pages opening in this context. */
  on(event: 'page', listener: (page: PageLike) => void): unknown
  /** Close the context with its pages, and discard what it stored. */
  close(): Promise<void>
}

/** A running browser. */
export interface BrowserLike {
  /** Open a context. */
  newContext(options: ContextOptions): Promise<ContextLike>
  /** Whether the browser process is still there. */
  isConnected(): boolean
  /** The browser's version string. */
  version(): string
  /** Close the browser. */
  close(): Promise<void>
}

/** A page as rendered. */
export interface RenderedPage {
  /** The URL the page ended on. */
  readonly url: string
  /** The HTTP status of the last document the top frame loaded. */
  readonly statusCode: number
  /** The document as HTML. */
  readonly html: string
}

/** A render that gave no page, with the kind of failure the protocol reports. */
export class RenderError extends Error {
  override readonly name = 'RenderError'

  /**
   * @param code - the kind of failure.
   * @param message - one sentence for the operator, without the URL.
   */
  constructor(readonly code: RenderErrorCode, message: string) {
    super(message)
  }
}

/** What a renderer is built from. */
export interface RendererOptions {
  /** Start the browser. Called again after the browser exits. */
  readonly launch: () => Promise<BrowserLike>
  /** The longest (ms) a render waits for the page's requests to stop once its document is parsed. */
  readonly settleMs: number
  /** Time (ms) a context may take to close before the browser counts as stuck. */
  readonly closeGraceMs: number
  /** Called when a context does not close in time. The service ends its process so that it is started afresh. */
  readonly onStuck: () => void
}

/** Resource types a text reading has no use for; their requests are failed before they are sent. */
const SKIPPED_RESOURCES: ReadonlySet<string> = new Set(['image', 'media', 'font'])

const CONTEXT_OPTIONS: ContextOptions = { acceptDownloads: false, serviceWorkers: 'block' }

/** Playwright's timeouts treat 0 as "none", so a spent budget is passed as its smallest real value. */
const SHORTEST_TIMEOUT_MS = 1

/**
 * Time (ms) of a render's budget kept for reading the document once the wait for a quiet network
 * ends. Reading the 1.4 MB document of a long encyclopedia article took under 100 ms on the
 * reference host under load.
 */
const READ_RESERVE_MS = 500

/**
 * Times one render asks for a running browser before it fails. The browser it finds may have
 * exited since the last render; the one started in its place is the second and last.
 */
const MAX_BROWSER_ATTEMPTS = 2

/** The status the egress proxy answers with for a destination its policy refuses. */
const PROXY_REFUSAL_STATUS = 403

/** Chromium's name for a network failure inside a navigation error's message. */
const NET_ERROR = /net::(ERR_[A-Z0-9_]+)/

/**
 * Turn what a failed navigation threw into a failure without the URL the browser's message holds.
 *
 * @param error - what `goto` rejected with.
 * @returns the render failure.
 */
function navigationFailure(error: unknown): RenderError {
  const { name, message } = error as Error
  if (name === 'TimeoutError') return new RenderError('timeout', 'the page did not load within its time budget')
  const net = NET_ERROR.exec(message)
  return new RenderError('navigation_failed', net === null ? 'the browser could not load the page' : `the browser could not load the page (net::${net[1] as string})`)
}

/**
 * Settle with `work`, or reject when the budget elapses or the caller aborts, whichever is first.
 *
 * @param work - the render in progress.
 * @param timeoutMs - the budget from now.
 * @param signal - the caller's cancellation.
 * @returns what `work` resolves with.
 * @throws RenderError `timeout` or `aborted`; otherwise what `work` rejects with.
 */
async function withinBudget<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T> {
  // Rejects when the budget elapses or the caller aborts, and never resolves.
  const ended = Promise.withResolvers<never>()
  const timer = setTimeout(() => { ended.reject(new RenderError('timeout', 'the page did not load within its time budget')) }, timeoutMs)
  const onAbort = (): void => { ended.reject(new RenderError('aborted', 'the caller ended the request')) }
  signal.addEventListener('abort', onAbort, { once: true })
  if (signal.aborted) onAbort()
  try {
    return await Promise.race([work, ended.promise])
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', onAbort)
  }
}

/** Load the URL in a new page of `context` and read its HTML, within `timeoutMs`. */
async function load(context: ContextLike, url: string, timeoutMs: number, settleMs: number): Promise<RenderedPage> {
  const startedAt = performance.now()
  const left = (): number => Math.max(SHORTEST_TIMEOUT_MS, timeoutMs - (performance.now() - startedAt))
  await context.route('**/*', (route) => {
    const decided = SKIPPED_RESOURCES.has(route.request().resourceType()) ? route.abort() : route.continue()
    decided.catch(() => {
      // The page closed while this request was held; there is nothing left to send or fail.
    })
  })
  const page = await context.newPage()
  // Any page that opens from here on was opened by the page itself: one render reads one page.
  context.on('page', (opened) => {
    opened.close().catch(() => {
      // The pop-up closed itself first.
    })
  })
  // The document the reading belongs to is the last one the top frame loaded: a page may send the
  // browser on from the first (a check that reloads when it passes, a redirect made by a script).
  let main: ResponseLike | undefined
  page.on('response', (response) => {
    if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) main = response
  })
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: left() })
  } catch (error: unknown) {
    throw navigationFailure(error)
  }
  // The wait stops short of the budget's end, so that a page that never goes quiet is still read.
  await page.waitForLoadState('networkidle', { timeout: Math.max(SHORTEST_TIMEOUT_MS, Math.min(settleMs, left() - READ_RESERVE_MS)) }).catch(() => {
    // Requests are still in flight at the end of the wait: the page is read as it is.
  })
  const document = main
  if (document === undefined) throw new RenderError('navigation_failed', 'the browser loaded no document')
  const refusal = await document.headerValue('proxy-status')
  if (refusal?.startsWith(`${PROXY_NAME};`) === true) {
    // The proxy wrote this document itself: 403 for a destination its policy refuses, another
    // status for one it allowed and could not get an answer from.
    throw document.status() === PROXY_REFUSAL_STATUS
      ? new RenderError('blocked', `the egress proxy refused the page's destination (${refusal})`)
      : new RenderError('navigation_failed', `the egress proxy got no answer from the page's destination (${refusal})`)
  }
  const html = await page.content()
  // The status and the refusal check above belong to `document`. A page that moved on while it was
  // read would be returned with the status of one document and the HTML of another.
  if (main !== document) throw new RenderError('navigation_failed', 'the page went to another document while it was being read')
  return { url: page.url(), statusCode: document.status(), html }
}

/** Renders pages in one browser, which it starts on first use and again after the browser exits. */
export class Renderer {
  private browser: Promise<BrowserLike> | undefined

  /** @param options - how to start the browser, and the bounds of a render besides its budget. */
  constructor(private readonly options: RendererOptions) {}

  /**
   * The running browser, started if there is none. Renders that arrive while it starts share the
   * one start.
   *
   * @returns the connected browser.
   * @throws RenderError `internal` when the browser exits as soon as it has started; otherwise
   *   what starting it threw.
   */
  async connected(): Promise<BrowserLike> {
    for (let attempts = 0; attempts < MAX_BROWSER_ATTEMPTS; attempts++) {
      this.browser ??= this.options.launch()
      const starting = this.browser
      try {
        const browser = await starting
        if (browser.isConnected()) return browser
      } catch (error: unknown) {
        if (this.browser === starting) this.browser = undefined
        throw error
      }
      // The browser exited since it was started. Forget it, unless a render already started the next one.
      if (this.browser === starting) this.browser = undefined
    }
    throw new RenderError('internal', 'the browser exits as soon as it has started')
  }

  /**
   * Render one URL in a context of its own.
   *
   * @param url - the `http:` or `https:` URL to load.
   * @param timeoutMs - the budget of the whole render.
   * @param signal - the caller's cancellation, which closes the context.
   * @returns the page's final URL, status and HTML.
   * @throws RenderError with the kind of failure.
   */
  async render(url: string, timeoutMs: number, signal: AbortSignal): Promise<RenderedPage> {
    let context: ContextLike | undefined
    let opening: Promise<ContextLike> | undefined
    const startedAt = performance.now()
    // Set from the `finally` below, which can run while the context is still opening.
    const state = { over: false }
    const close = async (): Promise<void> => {
      if (context === undefined) return
      const closing = context
      context = undefined
      await this.closeContext(closing)
    }
    const working = (async (): Promise<RenderedPage> => {
      const browser = await this.connected()
      opening = browser.newContext(CONTEXT_OPTIONS)
      const opened = await opening
      context = opened
      // The budget ran out or the caller left while the context was opening: load nothing in it.
      if (state.over) throw new RenderError('aborted', 'the render ended before its context opened')
      // Starting the browser and opening the context came out of this render's budget.
      return await load(opened, url, timeoutMs - (performance.now() - startedAt), this.options.settleMs)
    })()
    try {
      return await withinBudget(working, timeoutMs, signal)
    } finally {
      state.over = true
      // A running browser that was asked for a context and has neither opened it nor failed to
      // within the grace time is as stuck as one that does not close a context.
      if (context === undefined && opening !== undefined) void this.unlessStuck(opening)
      // Closing the context ends the page, its workers and its requests, and discards what it
      // stored. A context that opens after this point is closed as soon as it has.
      void working.then(close, close)
      await close()
    }
  }

  /** Close the browser, if one is running. */
  async stop(): Promise<void> {
    const starting = this.browser
    this.browser = undefined
    if (starting === undefined) return
    try {
      await (await starting).close()
    } catch {
      // The browser never started or is already gone: nothing is left to close.
    }
  }

  private closeContext(context: ContextLike): Promise<void> {
    return this.unlessStuck(context.close())
  }

  /** Wait for `work` to end either way, and report the browser stuck when it has not within the grace time. */
  private async unlessStuck(work: Promise<unknown>): Promise<void> {
    const stuck = setTimeout(this.options.onStuck, this.options.closeGraceMs)
    try {
      await work
    } catch {
      // A context that went away with its browser, or one that failed to open, which its render reports.
    } finally {
      clearTimeout(stuck)
    }
  }
}
