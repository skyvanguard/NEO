/**
 * The protocol between the provider in the NEO process and the render service in its container:
 * HTTP over a Unix domain socket. One request renders one URL; the reply is the page's HTML with
 * its final URL and status in headers, or a small JSON failure. Both sides import this module, so
 * a name or a limit cannot differ between them.
 *
 * @module @neo/web-fetch-browser/render-protocol
 */

/** `POST` here with a {@link RenderRequest} as JSON. */
export const RENDER_PATH = '/render'

/** `GET` here for the service's load: `{ ok, active, waiting }`. */
export const HEALTH_PATH = '/health'

/** Reply header: the HTTP status of the page's main document. */
export const HEADER_STATUS = 'x-neo-render-status'

/** Reply header: the URL the page ended on, percent-encoded as a URI component. */
export const HEADER_URL = 'x-neo-render-url'

/** Reply header: `1` when the HTML was cut at the service's size cap, else `0`. */
export const HEADER_TRUNCATED = 'x-neo-render-truncated'

/** Most bytes of a request body the service reads. */
export const MAX_REQUEST_BYTES = 16_384

/** Most bytes of a failure reply the provider reads. */
export const MAX_FAILURE_BYTES = 16_384

/**
 * Most characters of a final URL, percent-encoded as the reply header carries it, the service
 * reports; a longer one fails the render. Half of the header section Node's HTTP client accepts.
 */
export const MAX_FINAL_URL_CHARS = 8_192

/** The body of a render request. */
export interface RenderRequest {
  /** The `http:` or `https:` URL to load. */
  readonly url: string
  /** Time (ms) the service may spend on the page, waiting for a free slot included. */
  readonly timeoutMs: number
}

/**
 * Why a render gave no page: `invalid_request` for a request the service cannot read, `blocked`
 * for a URL it will not load or a destination the egress proxy refused, `busy` when no slot
 * came free in time, `timeout` when the page did not load within its budget, `navigation_failed`
 * for a network or browser error, `aborted` when the caller hung up, and `internal` for a fault
 * of the service itself.
 */
export type RenderErrorCode = 'invalid_request' | 'blocked' | 'busy' | 'timeout' | 'navigation_failed' | 'aborted' | 'internal'

/** The JSON body of a failure reply. */
export interface RenderFailure {
  /** The kind of failure. */
  readonly error: RenderErrorCode
  /** One sentence for the operator; it never contains the URL. */
  readonly message: string
}

/** The HTTP status a failure is sent with. */
export const FAILURE_STATUS: Readonly<Record<RenderErrorCode, number>> = {
  invalid_request: 400,
  blocked: 403,
  busy: 503,
  timeout: 504,
  navigation_failed: 502,
  aborted: 499,
  internal: 500,
}

/** The service's answer to a health request. */
export interface RenderHealth {
  /** Always true: a service that answers is up. */
  readonly ok: true
  /** Renders running now. */
  readonly active: number
  /** Renders waiting for a slot. */
  readonly waiting: number
}
