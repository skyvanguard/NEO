/**
 * The configuration of the two container processes, read from their environment. Every value is
 * validated when the process starts, and a value that cannot work stops it with a message that
 * names the variable: a proxy or a browser that starts with a setting it silently replaced is
 * worse than one that does not start.
 *
 * @module @neo/web-fetch-browser/service-config
 */

import { BlockList, isIP, isIPv4 } from 'node:net'
import { isAbsolute } from 'node:path'
import type { EgressPolicy } from './egress-policy.ts'
import type { EgressProxyLimits } from './egress-proxy.ts'
import type { RenderServiceLimits } from './render-service.ts'

/** A process environment. */
export type Env = Readonly<Record<string, string | undefined>>

/** What the egress proxy process runs with. */
export interface ProxyConfig {
  /** The address and port the proxy listens on: its address on the browser's network. */
  readonly listen: { readonly host: string; readonly port: number }
  /** The client addresses served: the browser container's. */
  readonly allowedClients: ReadonlySet<string>
  /** The allowed ports and the extra denied addresses. */
  readonly policy: EgressPolicy
  /** The bounds of the proxy. */
  readonly limits: EgressProxyLimits
  /** Time (ms) one DNS query may take; a name is tried twice. */
  readonly dnsTimeoutMs: number
}

/** What the render service process runs with. */
export interface RenderConfig {
  /** Absolute path, inside the container, of the Unix socket the service listens on. */
  readonly socketPath: string
  /** The egress proxy, as `http://<IPv4 address>:<port>`. */
  readonly proxyUrl: string
  /** The bounds of the service. */
  readonly limits: RenderServiceLimits
  /** The longest (ms) a render waits for the page's requests to stop once its document is parsed. */
  readonly settleMs: number
  /** Time (ms) a page's context may take to close before the service ends its process. */
  readonly closeGraceMs: number
}

/** The options the browser is started with. */
export interface ChromiumLaunchOptions {
  /** No window. */
  headless: true
  /** Chromium's own sandbox stays on: a renderer runs in namespaces of its own inside the container. */
  chromiumSandbox: true
  /** Every request, loopback included, goes to the egress proxy. */
  proxy: { server: string; bypass: string }
  /** Flags that close the ways around the proxy. */
  args: string[]
  /** The service ends the browser itself on a signal. */
  handleSIGINT: false
  /** The service ends the browser itself on a signal. */
  handleSIGTERM: false
  /** The service ends the browser itself on a signal. */
  handleSIGHUP: false
}

const MAX_PORT = 65_535

/** The longest delay a Node timer takes; a longer one is coerced to 1 ms. */
const MAX_TIMER_MS = 2_147_483_647

function fail(name: string, problem: string): never {
  throw new Error(`${name} ${problem}`)
}

function required(env: Env, name: string): string {
  const value = env[name]?.trim()
  if (value === undefined || value === '') return fail(name, 'is required')
  return value
}

/** A whole number of at least 1 from the environment, or `fallback` when the variable is unset or empty. */
function positiveInteger(env: Env, name: string, fallback: number): number {
  const value = env[name]?.trim()
  if (value === undefined || value === '') return fallback
  const parsed = /^[0-9]+$/.test(value) ? Number(value) : Number.NaN
  if (!Number.isSafeInteger(parsed) || parsed < 1) return fail(name, `must be a positive integer, got "${value}"`)
  return parsed
}

/** A time in milliseconds from the environment: a positive integer a timer can take. */
function milliseconds(env: Env, name: string, fallback: number): number {
  const value = positiveInteger(env, name, fallback)
  if (value > MAX_TIMER_MS) return fail(name, `must be at most ${MAX_TIMER_MS}, the longest delay a timer takes`)
  return value
}

function items(value: string): string[] {
  return value.split(',').map(item => item.trim()).filter(item => item !== '')
}

function port(name: string, value: string): number {
  const parsed = /^[0-9]{1,5}$/.test(value) ? Number(value) : 0
  if (parsed < 1 || parsed > MAX_PORT) return fail(name, `names "${value}", which is not a port`)
  return parsed
}

/** Build the deny-list from addresses and `address/prefix` networks of either family. */
function denyList(name: string, entries: readonly string[]): BlockList {
  const denied = new BlockList()
  for (const entry of entries) {
    const parts = entry.split('/')
    const address = parts[0] as string
    const prefix = parts[1]
    const family = isIP(address)
    if (family === 0 || parts.length > 2) return fail(name, `names "${entry}", which is not an address or a network`)
    const type = family === 4 ? 'ipv4' : 'ipv6'
    if (prefix === undefined) {
      denied.addAddress(address, type)
      continue
    }
    const bits = /^[0-9]{1,3}$/.test(prefix) ? Number(prefix) : -1
    if (bits < 0 || bits > (family === 4 ? 32 : 128)) return fail(name, `names "${entry}", whose prefix length is not valid`)
    denied.addSubnet(address, bits, type)
  }
  return denied
}

/**
 * Read the egress proxy's configuration.
 *
 * @param env - the process environment.
 * @returns the validated configuration.
 * @throws Error naming the variable that is missing or cannot work.
 */
export function readProxyConfig(env: Env): ProxyConfig {
  const listen = /^([0-9.]+):([0-9]+)$/.exec(required(env, 'NEO_BROWSER_PROXY_LISTEN'))
  if (listen === null || !isIPv4(listen[1] as string)) return fail('NEO_BROWSER_PROXY_LISTEN', 'must be <IPv4 address>:<port>')
  // Every address would include the proxy's address on its way out, where anything on that network could use it.
  if (listen[1] === '0.0.0.0') return fail('NEO_BROWSER_PROXY_LISTEN', 'must name the proxy\'s address on the browser\'s network, not every address')
  const clients = items(required(env, 'NEO_BROWSER_PROXY_CLIENTS'))
  const stranger = clients.find(client => !isIPv4(client))
  if (stranger !== undefined) return fail('NEO_BROWSER_PROXY_CLIENTS', `names "${stranger}", which is not an IPv4 address`)
  const named = env.NEO_BROWSER_PROXY_PORTS?.trim()
  const ports = items(named === undefined || named === '' ? '80,443' : named).map(value => port('NEO_BROWSER_PROXY_PORTS', value))
  if (ports.length === 0) return fail('NEO_BROWSER_PROXY_PORTS', 'must name at least one port')
  const limits: EgressProxyLimits = {
    maxConnections: positiveInteger(env, 'NEO_BROWSER_PROXY_MAX_CONNECTIONS', 256),
    maxHeaderBytes: positiveInteger(env, 'NEO_BROWSER_PROXY_MAX_HEADER_BYTES', 16_384),
    headerTimeoutMs: milliseconds(env, 'NEO_BROWSER_PROXY_HEADER_TIMEOUT_MS', 10_000),
    connectTimeoutMs: milliseconds(env, 'NEO_BROWSER_PROXY_CONNECT_TIMEOUT_MS', 10_000),
    idleTimeoutMs: milliseconds(env, 'NEO_BROWSER_PROXY_IDLE_TIMEOUT_MS', 30_000),
    maxConnectionMs: milliseconds(env, 'NEO_BROWSER_PROXY_MAX_CONNECTION_MS', 120_000),
    maxConnectionBytes: positiveInteger(env, 'NEO_BROWSER_PROXY_MAX_CONNECTION_BYTES', 64 * 1024 * 1024),
  }
  // Node's server refuses to start otherwise: a request cannot be given less time than its header section.
  if (limits.headerTimeoutMs >= limits.maxConnectionMs) {
    return fail('NEO_BROWSER_PROXY_HEADER_TIMEOUT_MS', 'must be less than NEO_BROWSER_PROXY_MAX_CONNECTION_MS')
  }
  return {
    listen: { host: listen[1] as string, port: port('NEO_BROWSER_PROXY_LISTEN', listen[2] as string) },
    allowedClients: new Set(clients),
    policy: {
      allowedPorts: new Set(ports),
      denied: denyList('NEO_BROWSER_PROXY_DENY', items(env.NEO_BROWSER_PROXY_DENY ?? '')),
    },
    limits,
    dnsTimeoutMs: milliseconds(env, 'NEO_BROWSER_PROXY_DNS_TIMEOUT_MS', 3_000),
  }
}

/**
 * Read the render service's configuration.
 *
 * @param env - the process environment.
 * @returns the validated configuration.
 * @throws Error naming the variable that is missing or cannot work.
 */
export function readRenderConfig(env: Env): RenderConfig {
  const socketPath = required(env, 'NEO_BROWSER_SOCKET')
  if (!isAbsolute(socketPath)) return fail('NEO_BROWSER_SOCKET', 'must be an absolute path')
  const proxyUrl = required(env, 'NEO_BROWSER_PROXY_URL')
  // An address, not a name: the browser's network resolves no outside name, and must not need to.
  const proxy = /^http:\/\/([0-9.]+):([0-9]+)$/.exec(proxyUrl)
  if (proxy === null || !isIPv4(proxy[1] as string)) return fail('NEO_BROWSER_PROXY_URL', 'must be http://<IPv4 address>:<port>')
  port('NEO_BROWSER_PROXY_URL', proxy[2] as string)
  return {
    socketPath,
    proxyUrl,
    limits: {
      maxConcurrent: positiveInteger(env, 'NEO_BROWSER_MAX_RENDERS', 2),
      maxWaiting: positiveInteger(env, 'NEO_BROWSER_MAX_WAITING', 8),
      maxRenderMs: milliseconds(env, 'NEO_BROWSER_MAX_RENDER_MS', 60_000),
      maxHtmlBytes: positiveInteger(env, 'NEO_BROWSER_MAX_HTML_BYTES', 5_000_000),
    },
    settleMs: milliseconds(env, 'NEO_BROWSER_SETTLE_MS', 3_000),
    closeGraceMs: milliseconds(env, 'NEO_BROWSER_CLOSE_GRACE_MS', 5_000),
  }
}

/**
 * The options the browser is started with. The proxy serves every scheme and nothing bypasses it:
 * `<-loopback>` removes Chromium's built-in rule that sends `localhost` and `127.0.0.1` direct.
 * QUIC is off because it is UDP, which an HTTP proxy does not carry; WebRTC may use no UDP path
 * that avoids the proxy; and the browser's own resolver answers "not found" for every name, since
 * the proxy is the one that resolves. That rule covers address literals too, so the proxy's own
 * address is excluded from it: without the exclusion the browser cannot find its proxy. The
 * container's network gives none of these a route either: the flags make the browser not try.
 *
 * @param proxyUrl - the egress proxy, as `http://<IPv4 address>:<port>`.
 * @returns the launch options.
 */
export function chromiumLaunchOptions(proxyUrl: string): ChromiumLaunchOptions {
  return {
    headless: true,
    chromiumSandbox: true,
    proxy: { server: proxyUrl, bypass: '<-loopback>' },
    args: [
      '--disable-quic',
      '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
      `--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE ${new URL(proxyUrl).hostname}`,
    ],
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  }
}
