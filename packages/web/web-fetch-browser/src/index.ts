/**
 * `@neo/web-fetch-browser`: registers the `browser` `WebFetchProvider` with `ctx.web`. The
 * provider has a headless browser, which runs in a container that reaches the public web through
 * an egress proxy and nothing else, load a URL and return the page's HTML after its scripts ran.
 * A function/namespace plugin: it registers INTO the seam's fetch registry. A deployment names it
 * as `fetchFallbackProvider`, so that `web_fetch` asks it only for a page the plain provider
 * could not read.
 *
 * This entry is the part that runs in the NEO process. The render service and the egress proxy
 * are the same package's `bin.ts`, built as one file that runs in the two containers.
 *
 * @module @neo/web-fetch-browser
 */

import { isAbsolute } from 'node:path'
import type { Context } from '@neo/cordis'
import z from '@neo/schemastery'
import type {} from '@neo/web'
import { BrowserFetchProvider, MIN_RENDER_BUDGET_MS, RENDER_REPLY_ALLOWANCE_MS } from './provider.ts'
import type { BrowserFetchLimits } from './provider.ts'

export { BROWSER_FETCH_PROVIDER_ID, BrowserFetchProvider, MIN_RENDER_BUDGET_MS, RENDER_REPLY_ALLOWANCE_MS } from './provider.ts'
export type { BrowserFetchLimits } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-fetch-browser'

/** The web seam this provider registers into. */
export const inject = ['web']

/**
 * Default budget (ms) of one fetch. `web_fetch` gives a second reading what its 30-second
 * tool-call budget leaves after a 1-second margin and the 15 seconds promised to the extraction
 * of the rendered page; 10 seconds here leaves 4 for the first reading, which took 0.9 to 1.6 on
 * the pages that needed the browser. The renders themselves took 0.6 to 3.5 seconds. A deployment
 * with a longer tool-call budget may raise it.
 */
export const DEFAULT_BROWSER_FETCH_TIMEOUT_MS = 10_000

/** The longest delay a Node timer takes; a longer one is coerced to 1 ms. */
const MAX_NODE_TIMER_DELAY_MS = 2_147_483_647

/** The longest socket path accepted, in bytes: a Unix socket address holds 104 to 108 with its terminator. */
const MAX_SOCKET_PATH_BYTES = 100

/** Plugin config: where the render service listens, and the bounds of a fetch. */
export interface Config {
  /** Absolute path of the render service's Unix domain socket. Required. */
  socketPath: string
  /** Budget (ms) of one fetch: the address check, the render and the reply. Defaults to 10000. */
  timeoutMs?: number
  /** Most bytes of HTML read from the service. Defaults to 5000000. */
  maxResponseBytes?: number
  /** Maximum accepted length of the request URL and of the URL the page ended on. Defaults to 2048. */
  maxUrlLength?: number
}

export const Config: z<Config> = z.object({
  socketPath: z.string().required(),
  timeoutMs: z.number().default(DEFAULT_BROWSER_FETCH_TIMEOUT_MS),
  maxResponseBytes: z.number().default(5_000_000),
  maxUrlLength: z.number().default(2048),
})

/** Complete config after schemastery applies every field default. */
type ResolvedConfig = Required<Config>

/** A byte or length cap must be a positive integer. */
function assertPositiveInteger(field: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) throw new Error(`web-fetch-browser: ${field} must be a positive integer`)
}

/**
 * Register the browser fetch provider with `ctx.web`. A config that cannot work throws here. A
 * render service that is not running does not: the provider then reports itself unavailable, and
 * a consumer that asked for it as a fallback keeps its first result.
 */
export function apply(ctx: Context, config: Config): void {
  // schemastery (Config) has already filled every defaulted field.
  const resolved = config as ResolvedConfig
  if (!isAbsolute(resolved.socketPath)) throw new Error('web-fetch-browser: socketPath must be an absolute path')
  if (Buffer.byteLength(resolved.socketPath) > MAX_SOCKET_PATH_BYTES) {
    throw new Error(`web-fetch-browser: socketPath must be at most ${MAX_SOCKET_PATH_BYTES} bytes, the room a Unix socket address has`)
  }
  const shortestBudgetMs = MIN_RENDER_BUDGET_MS + RENDER_REPLY_ALLOWANCE_MS
  if (!Number.isInteger(resolved.timeoutMs) || resolved.timeoutMs < shortestBudgetMs || resolved.timeoutMs > MAX_NODE_TIMER_DELAY_MS) {
    throw new Error(`web-fetch-browser: timeoutMs must be an integer from ${shortestBudgetMs} to ${MAX_NODE_TIMER_DELAY_MS}`)
  }
  assertPositiveInteger('maxResponseBytes', resolved.maxResponseBytes)
  assertPositiveInteger('maxUrlLength', resolved.maxUrlLength)
  const limits: BrowserFetchLimits = {
    socketPath: resolved.socketPath,
    timeoutMs: resolved.timeoutMs,
    maxResponseBytes: resolved.maxResponseBytes,
    maxUrlLength: resolved.maxUrlLength,
  }
  ctx.web.registerFetchProvider(new BrowserFetchProvider(limits))
}
