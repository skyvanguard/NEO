/**
 * The render service's HTTP face, served on a Unix domain socket in a directory the NEO host
 * shares with the container: `POST /render` renders one URL, `GET /health` reports load. It
 * validates the request, bounds how many renders run and wait at once, caps the HTML it returns,
 * and ends a render whose caller hung up. What it reports of its work is counts, sizes and
 * durations: never a URL or a host.
 *
 * @module @neo/web-fetch-browser/render-service
 */

import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { isBlockedAddress } from '@neo/web-fetch-http/address'
import {
  FAILURE_STATUS,
  HEADER_STATUS,
  HEADER_TRUNCATED,
  HEADER_URL,
  HEALTH_PATH,
  MAX_FINAL_URL_CHARS,
  MAX_REQUEST_BYTES,
  RENDER_PATH,
} from './render-protocol.ts'
import type { RenderErrorCode, RenderFailure, RenderHealth, RenderRequest } from './render-protocol.ts'
import { RenderError } from './renderer.ts'
import type { RenderedPage } from './renderer.ts'

/** The bounds of the service. */
export interface RenderServiceLimits {
  /** Renders running at once. */
  readonly maxConcurrent: number
  /** Renders waiting for a slot at once; a further request is answered `busy`. */
  readonly maxWaiting: number
  /** The longest (ms) one render may take, whatever its request asks for. */
  readonly maxRenderMs: number
  /** Most bytes of HTML returned; a longer document is cut there and marked truncated. */
  readonly maxHtmlBytes: number
}

/** What the service reports of its work. */
export type RenderEvent =
  | { readonly kind: 'rendered'; readonly statusCode: number; readonly bytes: number; readonly truncated: boolean; readonly ms: number }
  | { readonly kind: 'failed'; readonly error: RenderErrorCode; readonly ms: number; readonly fault?: string }

/** What a service is built from. */
export interface RenderServiceOptions {
  /** Render one URL within a budget; rejects with a {@link RenderError}. */
  readonly render: (url: string, timeoutMs: number, signal: AbortSignal) => Promise<RenderedPage>
  /** The bounds of the service. */
  readonly limits: RenderServiceLimits
  /** Told of every render that ended. */
  readonly onEvent: (event: RenderEvent) => void
}

/**
 * Cut a text to at most `maxBytes` of UTF-8 without ending inside a character.
 *
 * @param text - the text to bound.
 * @param maxBytes - the most bytes kept.
 * @returns the kept bytes, and whether anything was cut.
 */
export function capUtf8(text: string, maxBytes: number): { bytes: Buffer; truncated: boolean } {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return { bytes, truncated: false }
  let end = maxBytes
  // A continuation byte at the cut means the cut is inside a character: step back to its first byte.
  while (end > 0 && ((bytes[end] as number) & 0xC0) === 0x80) end -= 1
  return { bytes: bytes.subarray(0, end), truncated: true }
}

/**
 * Validate a render request's body. The scheme and literal-address checks repeat, inside the
 * container, what the provider checks before it sends the request; the egress proxy is what
 * enforces them for every request the page then makes.
 *
 * @param body - the request body as received.
 * @param maxRenderMs - the service's cap on a render's budget.
 * @returns the URL as the URL parser writes it, and the budget capped.
 * @throws RenderError `invalid_request` for a body that is not a request, `blocked` for a URL the
 *   service does not load.
 */
export function parseRenderRequest(body: Buffer, maxRenderMs: number): RenderRequest {
  let value: unknown
  try {
    value = JSON.parse(body.toString('utf8'))
  } catch {
    throw new RenderError('invalid_request', 'the request body is not JSON')
  }
  if (typeof value !== 'object' || value === null) throw new RenderError('invalid_request', 'the request body is not an object')
  const { url, timeoutMs } = value as Record<string, unknown>
  if (typeof url !== 'string' || typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 1) {
    throw new RenderError('invalid_request', 'the request needs a url string and a positive timeoutMs')
  }
  let target: URL
  try {
    target = new URL(url)
  } catch {
    throw new RenderError('invalid_request', 'the url is not a URL')
  }
  if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.username !== '' || target.password !== '') {
    throw new RenderError('blocked', 'only http and https URLs without credentials are rendered')
  }
  const host = target.hostname.startsWith('[') ? target.hostname.slice(1, -1) : target.hostname
  if (isBlockedAddress(host)) throw new RenderError('blocked', 'the URL names a private or reserved address')
  return { url: target.href, timeoutMs: Math.min(Math.floor(timeoutMs), maxRenderMs) }
}

/** Read a request body, refusing one longer than the protocol allows. */
async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    size += (chunk as Buffer).length
    if (size > MAX_REQUEST_BYTES) throw new RenderError('invalid_request', 'the request body is too large')
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks)
}

/**
 * The slots renders run in, and the line of renders waiting for one. A render that cannot start
 * waits its turn, for no longer than its own budget; when the line is full it is refused at once.
 */
export class RenderSlots {
  private active = 0
  private readonly line: (() => void)[] = []

  /**
   * @param maxConcurrent - renders running at once.
   * @param maxWaiting - renders waiting at once.
   */
  constructor(private readonly maxConcurrent: number, private readonly maxWaiting: number) {}

  /** Renders running and waiting now. */
  get load(): { active: number; waiting: number } {
    return { active: this.active, waiting: this.line.length }
  }

  /**
   * Take a slot, waiting for one if all are in use.
   *
   * @param waitMs - the longest to wait.
   * @param signal - the caller's cancellation, which gives up the place in line.
   * @throws RenderError `busy` when the line is full or no slot came free in time, `aborted` when
   *   the caller left while waiting.
   */
  async take(waitMs: number, signal: AbortSignal): Promise<void> {
    // A caller that left before it got here would wait in line for a slot it no longer wants.
    if (signal.aborted) throw new RenderError('aborted', 'the caller ended the request before its render started')
    if (this.active < this.maxConcurrent) {
      this.active += 1
      return
    }
    if (this.line.length >= this.maxWaiting) throw new RenderError('busy', 'every render slot is in use and the waiting line is full')
    await new Promise<void>((resolve, reject) => {
      const leave = (error: RenderError): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        this.line.splice(this.line.indexOf(enter), 1)
        reject(error)
      }
      const onAbort = (): void => { leave(new RenderError('aborted', 'the caller ended the request while it waited for a slot')) }
      const timer = setTimeout(() => { leave(new RenderError('busy', 'no render slot came free in time')) }, waitMs)
      // Called by `release` with the slot it frees, which passes to this render without being given up.
      const enter = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        resolve()
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.line.push(enter)
    })
  }

  /** Give a slot back: to the first render in line, or to the pool. */
  release(): void {
    const next = this.line.shift()
    if (next === undefined) this.active -= 1
    else next()
  }
}

/**
 * The name of what was thrown and, when it has one, its error code: enough to tell faults apart
 * in a log, and nothing of the message, which may hold a URL or a host name.
 *
 * @param error - what was thrown.
 * @returns the name, followed by the code when there is one.
 */
export function faultKind(error: unknown): string {
  // `Object` gives what was thrown properties to read even when it is `null` or `undefined`.
  const { name, code } = Object(error) as { name?: unknown; code?: unknown }
  return typeof code === 'string' ? `${String(name)} ${code}` : String(name)
}

function sendJson(response: ServerResponse, status: number, body: RenderFailure | RenderHealth): void {
  const bytes = Buffer.from(JSON.stringify(body), 'utf8')
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': bytes.length })
  response.end(bytes)
}

/**
 * Build the render service. The caller listens on it, on a Unix socket only the NEO user can open.
 *
 * @param options - the renderer, the bounds and the event sink.
 * @returns the HTTP server, not yet listening.
 */
export function createRenderService(options: RenderServiceOptions): Server {
  const { limits } = options
  const slots = new RenderSlots(limits.maxConcurrent, limits.maxWaiting)

  async function render(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const startedAt = performance.now()
    const elapsed = (): number => Math.round(performance.now() - startedAt)
    const caller = new AbortController()
    // Fires when the caller hangs up, and also after an answer is sent, when it changes nothing.
    response.once('close', () => { caller.abort() })
    try {
      const order = parseRenderRequest(await readBody(request), limits.maxRenderMs)
      await slots.take(order.timeoutMs, caller.signal)
      let page: RenderedPage
      try {
        // The time spent waiting for the slot came out of this render's budget.
        page = await options.render(order.url, Math.max(1, order.timeoutMs - elapsed()), caller.signal)
      } finally {
        slots.release()
      }
      const finalUrl = encodeURIComponent(page.url)
      if (finalUrl.length > MAX_FINAL_URL_CHARS) throw new RenderError('navigation_failed', 'the page ended on a URL too long to report')
      const { bytes, truncated } = capUtf8(page.html, limits.maxHtmlBytes)
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': bytes.length,
        [HEADER_STATUS]: String(page.statusCode),
        [HEADER_URL]: finalUrl,
        [HEADER_TRUNCATED]: truncated ? '1' : '0',
      })
      response.end(bytes)
      options.onEvent({ kind: 'rendered', statusCode: page.statusCode, bytes: bytes.length, truncated, ms: elapsed() })
    } catch (error: unknown) {
      // Anything that is not a render failure is the caller hanging up mid-request or a fault of
      // this service; the detail of a fault stays out of the reply.
      const failure = error instanceof RenderError
        ? error
        : caller.signal.aborted ? new RenderError('aborted', 'the caller ended the request') : new RenderError('internal', 'the render service failed')
      // The kind of a fault is logged for the operator: its name and code, never its message,
      // which may hold the URL.
      const fault = failure.code === 'internal' ? { fault: faultKind(error) } : {}
      options.onEvent({ kind: 'failed', error: failure.code, ms: elapsed(), ...fault })
      sendJson(response, FAILURE_STATUS[failure.code], { error: failure.code, message: failure.message })
    }
  }

  const server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === HEALTH_PATH) {
      sendJson(response, 200, { ok: true, ...slots.load })
      return
    }
    if (request.method !== 'POST' || request.url !== RENDER_PATH) {
      sendJson(response, 404, { error: 'invalid_request', message: 'the service answers POST /render and GET /health' })
      return
    }
    void render(request, response)
  })
  return server
}
