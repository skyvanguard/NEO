/**
 * The egress proxy: the only way out of the network the browser container sits on. It serves two
 * kinds of request from one client address list: `CONNECT host:port`, answered with a byte tunnel,
 * and a plain-HTTP request in absolute form, which it sends on as a new request of its own. Either
 * way the destination passes `decideEgress` first and the connection goes to the address that was
 * checked. Every client connection is bounded in number, idle time, lifetime and bytes, and serves
 * one request at a time, so the connections to destinations are bounded with it: each belongs to
 * one client connection and is closed with it.
 *
 * Requests are parsed by Node's HTTP server in its strict mode, and a forwarded request is written
 * again from its parsed parts, with the framing of its body stated by the proxy, on a connection
 * used for that request alone, so bytes a client hides in one request cannot become a second
 * request upstream.
 *
 * @module @neo/web-fetch-browser/egress-proxy
 */

import { createServer, request as httpRequest, STATUS_CODES } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { decideEgress, parseAuthority } from './egress-policy.ts'
import type { Authority, EgressPolicy, EgressRefusal, ResolveHost } from './egress-policy.ts'

/** The name this proxy gives itself in the `Proxy-Status` header of an answer it wrote (RFC 9209). */
export const PROXY_NAME = 'neo-browser-proxy'

/** The bounds of the proxy. */
export interface EgressProxyLimits {
  /** Client connections accepted at once; further ones are closed on arrival. */
  readonly maxConnections: number
  /** Most bytes of a request's header section. */
  readonly maxHeaderBytes: number
  /** Time (ms) a client has to send a complete header section. */
  readonly headerTimeoutMs: number
  /** Time (ms) allowed for the TCP connection to a destination. */
  readonly connectTimeoutMs: number
  /** Time (ms) without traffic after which a connection is closed. */
  readonly idleTimeoutMs: number
  /** The longest (ms) a client connection lives, whatever passes through it. */
  readonly maxConnectionMs: number
  /** Most bytes relayed for one tunnel or one forwarded request, both directions together. */
  readonly maxConnectionBytes: number
}

/**
 * Why a destination that passed the policy was not served: it could not be connected to, it did
 * not accept the connection in time, or it answered with a status line that cannot be passed on.
 */
export type EgressFailure = 'connection_refused' | 'connection_timeout' | 'http_protocol_error'

/** What the proxy reports of its work: counts, sizes and durations, and never a host or a URL. */
export type EgressEvent =
  | { readonly kind: 'client_refused' }
  | { readonly kind: 'refused'; readonly via: 'connect' | 'http'; readonly reason: EgressRefusal | EgressFailure }
  | { readonly kind: 'served'; readonly via: 'connect' | 'http'; readonly port: number; readonly bytes: number; readonly ms: number }

/** What a proxy is built from. */
export interface EgressProxyOptions {
  /** The allowed ports and the extra denied addresses. */
  readonly policy: EgressPolicy
  /** The resolver for host names. */
  readonly resolve: ResolveHost
  /** Open a TCP connection to an address the policy allowed. */
  readonly connect: (address: string, port: number) => Socket
  /** The client addresses served; a connection from any other address is closed unanswered. */
  readonly allowedClients: ReadonlySet<string>
  /** The bounds of the proxy. */
  readonly limits: EgressProxyLimits
  /** Told of every refusal and every finished connection. */
  readonly onEvent: (event: EgressEvent) => void
}

/** Headers that belong to one connection and are not passed on (RFC 9110 section 7.6.1). */
const HOP_BY_HOP: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/**
 * Request headers the proxy sets itself: `Host` from the request target; `Expect`, which Node's
 * server has already answered with `100 Continue`; and `Content-Length`, which {@link bodyFraming}
 * writes again from what the server parsed, so that a client cannot have it removed by naming it
 * in `Connection`.
 */
const REPLACED_REQUEST_HEADERS: ReadonlySet<string> = new Set(['host', 'expect', 'content-length'])

const NONE: ReadonlySet<string> = new Set()

/**
 * Keep the end-to-end headers of a message: drop the hop-by-hop ones, the ones its `Connection`
 * header names, and the ones in `replaced`.
 *
 * @param raw - the message's headers as Node parsed them: names and values alternating.
 * @param replaced - lower-case names the caller sets itself.
 * @returns the kept headers in the same alternating form, order and duplicates preserved.
 */
export function endToEndHeaders(raw: readonly string[], replaced: ReadonlySet<string>): string[] {
  const named = new Set<string>()
  for (let index = 0; index < raw.length; index += 2) {
    if ((raw[index] as string).toLowerCase() !== 'connection') continue
    for (const token of (raw[index + 1] as string).split(',')) named.add(token.trim().toLowerCase())
  }
  const kept: string[] = []
  for (let index = 0; index < raw.length; index += 2) {
    const name = (raw[index] as string).toLowerCase()
    if (HOP_BY_HOP.has(name) || named.has(name) || replaced.has(name)) continue
    kept.push(raw[index] as string, raw[index + 1] as string)
  }
  return kept
}

/**
 * The headers that frame the body of a forwarded request, from what Node's server parsed: chunked
 * when the client sent chunks, else the length it declared. Node's client states neither by itself
 * for a method that usually has no body, and would then write the body as bytes the destination
 * reads as a second request.
 *
 * @param request - the client's request.
 * @returns the framing headers, names and values alternating; none for a request without a body.
 */
function bodyFraming(request: IncomingMessage): string[] {
  if (request.headers['transfer-encoding'] !== undefined) return ['Transfer-Encoding', 'chunked']
  const length = request.headers['content-length']
  return length === undefined ? [] : ['Content-Length', length]
}

/** The destination, path and `Host` value of a plain-HTTP proxy request. */
interface ForwardTarget {
  readonly destination: Authority
  readonly path: string
  readonly hostHeader: string
}

/**
 * Parse the absolute-form target of a plain-HTTP proxy request.
 *
 * @param target - the request target as the client sent it.
 * @returns its parts, or `undefined` when it is not an `http:` URL without credentials.
 */
function parseForwardTarget(target: string): ForwardTarget | undefined {
  let url: URL
  try {
    url = new URL(target)
  } catch {
    // Not a URL: an origin-form path or noise. The caller answers 400.
    return undefined
  }
  if (url.protocol !== 'http:' || url.username !== '' || url.password !== '') return undefined
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname
  return { destination: { host, port: url.port === '' ? 80 : Number(url.port) }, path: `${url.pathname}${url.search}`, hostHeader: url.host }
}

/** The lowest status code an HTTP response may carry; Node's parser accepts a lower one and its writer throws on it. */
const MIN_STATUS_CODE = 100

/** The HTTP status of an answer the proxy writes itself: a bad request, a refused destination, a failed or slow connection. */
type RefusalStatus = 400 | 403 | 502 | 504

/** Why the proxy did not serve a request: the policy refused it, or the destination could not be connected to. */
type RefusalReason = EgressRefusal | EgressFailure

function proxyStatus(reason: RefusalReason): string {
  return `${PROXY_NAME}; error=${reason}`
}

/** Answer a `CONNECT` the proxy will not serve, and close. */
function refuseTunnel(options: EgressProxyOptions, client: Socket, status: RefusalStatus, reason: RefusalReason): void {
  options.onEvent({ kind: 'refused', via: 'connect', reason })
  client.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nProxy-Status: ${proxyStatus(reason)}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
}

/** Answer a plain-HTTP request the proxy will not serve, and close. */
function refuseRequest(options: EgressProxyOptions, response: ServerResponse, status: RefusalStatus, reason: RefusalReason): void {
  options.onEvent({ kind: 'refused', via: 'http', reason })
  response.writeHead(status, { 'proxy-status': proxyStatus(reason), 'content-type': 'text/plain; charset=utf-8', 'connection': 'close' })
  response.end(`The egress proxy refused this request (${reason}).\n`)
}

/** Serve one `CONNECT`: check the destination, connect to the checked address, relay bytes both ways. */
async function tunnel(options: EgressProxyOptions, request: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
  const { limits } = options
  // Node's server has let go of this socket: its errors and its idle time are handled here from now on.
  client.on('error', () => {
    // A reset by the client. The close handler below releases the destination's side.
  })
  client.setTimeout(limits.idleTimeoutMs, () => { client.destroy() })
  const destination = parseAuthority(request.url as string)
  if (destination === undefined) {
    refuseTunnel(options, client, 400, 'http_request_error')
    return
  }
  const decision = await decideEgress(destination, options.policy, options.resolve)
  if (!decision.allowed) {
    refuseTunnel(options, client, 403, decision.reason)
    return
  }
  // The client left while the name was resolved: nothing to connect for.
  if (client.destroyed) return

  const startedAt = performance.now()
  const upstream = options.connect(decision.address, decision.port)
  let established = false
  let timedOut = false
  let bytes = head.length
  const giveUp = setTimeout(() => {
    timedOut = true
    upstream.destroy()
  }, limits.connectTimeoutMs)
  const account = (chunk: Buffer): void => {
    bytes += chunk.length
    if (bytes > limits.maxConnectionBytes) {
      client.destroy()
      upstream.destroy()
    }
  }
  upstream.on('error', () => {
    // Refused, reset or unreachable. The close handler below answers or closes the client.
  })
  upstream.once('connect', () => {
    clearTimeout(giveUp)
    established = true
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    upstream.write(head)
    client.on('data', account).pipe(upstream)
    upstream.on('data', account).pipe(client)
  })
  upstream.once('close', () => {
    clearTimeout(giveUp)
    if (!established) {
      refuseTunnel(options, client, timedOut ? 504 : 502, timedOut ? 'connection_timeout' : 'connection_refused')
      return
    }
    options.onEvent({ kind: 'served', via: 'connect', port: decision.port, bytes, ms: Math.round(performance.now() - startedAt) })
    // End, not destroy: what the destination sent last is still on its way to the client.
    client.end()
  })
  client.once('close', () => { upstream.destroy() })
}

/**
 * Serve one plain-HTTP request: check the destination, send the request on as a new one, relay the answer.
 *
 * @param options - the proxy's policy, connector and bounds.
 * @param request - the client's request.
 * @param response - the answer to the client.
 * @param busy - the client connections that have a request in progress.
 */
async function forward(
  options: EgressProxyOptions,
  request: IncomingMessage,
  response: ServerResponse,
  busy: WeakSet<Socket>,
): Promise<void> {
  const { limits } = options
  const client = request.socket
  // One request at a time per client connection. A browser sends the next one after the answer; a
  // client that sends several at once would open one destination connection for each.
  if (busy.has(client)) {
    refuseRequest(options, response, 400, 'http_request_error')
    return
  }
  busy.add(client)
  response.once('close', () => { busy.delete(client) })
  const target = parseForwardTarget(request.url as string)
  if (target === undefined) {
    refuseRequest(options, response, 400, 'http_request_error')
    return
  }
  const decision = await decideEgress(target.destination, options.policy, options.resolve)
  if (!decision.allowed) {
    refuseRequest(options, response, 403, decision.reason)
    return
  }
  // The client left while the name was resolved: nothing to connect for.
  if (response.destroyed) return

  const startedAt = performance.now()
  const socket = options.connect(decision.address, decision.port)
  socket.on('error', () => {
    // Refused, reset or unreachable, possibly before the request below listens. Its close handler answers.
  })
  let answered = false
  let failure: EgressFailure = 'connection_refused'
  let bytes = 0
  const giveUp = setTimeout(() => {
    failure = 'connection_timeout'
    socket.destroy()
  }, limits.connectTimeoutMs)
  socket.once('connect', () => { clearTimeout(giveUp) })
  const account = (chunk: Buffer): void => {
    bytes += chunk.length
    if (bytes > limits.maxConnectionBytes) {
      response.destroy()
      socket.destroy()
    }
  }
  const upstream = httpRequest({
    method: request.method,
    path: target.path,
    headers: [...endToEndHeaders(request.rawHeaders, REPLACED_REQUEST_HEADERS), 'Host', target.hostHeader, ...bodyFraming(request)],
    setHost: false,
    // One connection per forwarded request, to the checked address, never reused. No `agent` option
    // at all: Node uses `createConnection` only then, and an agent, even `false`, would open its own
    // connection to the default host instead.
    createConnection: () => socket,
  })
  upstream.on('error', () => {
    // Refused, reset or cut short. The close handler below answers or closes the client.
  })
  upstream.once('response', (answer) => {
    const status = answer.statusCode as number
    // The status line is the destination's bytes, and the destination may be hostile. A code below
    // 100 would make the writer throw; the close handler answers for it instead.
    if (status < MIN_STATUS_CODE) {
      failure = 'http_protocol_error'
      socket.destroy()
      return
    }
    answered = true
    // The reason phrase is not passed on: it carries nothing, and the writer throws on the control
    // characters the parser lets through in it.
    response.writeHead(status, endToEndHeaders(answer.rawHeaders, NONE))
    answer.on('data', account).pipe(response)
    answer.once('close', () => {
      // A body the destination did not finish must not look finished to the client.
      if (!answer.complete) response.destroy()
    })
  })
  upstream.once('close', () => {
    clearTimeout(giveUp)
    if (!answered) {
      refuseRequest(options, response, failure === 'connection_timeout' ? 504 : 502, failure)
      return
    }
    options.onEvent({ kind: 'served', via: 'http', port: decision.port, bytes, ms: Math.round(performance.now() - startedAt) })
  })
  // The destination's side lives no longer than the answer it is for, and so no longer than the
  // client connection, whose idle time and lifetime the server bounds.
  response.once('close', () => { socket.destroy() })
  request.on('data', account).pipe(upstream)
}

/**
 * Build the proxy server. The caller listens on it: on the address of the browser's network only,
 * so that nothing but the browser container can connect.
 *
 * @param options - the policy, the resolver, the connector, the served clients, the bounds and
 *   the event sink.
 * @returns the HTTP server, not yet listening.
 */
export function createEgressProxy(options: EgressProxyOptions): Server {
  const { limits } = options
  const server = createServer({
    maxHeaderSize: limits.maxHeaderBytes,
    headersTimeout: limits.headerTimeoutMs,
    requestTimeout: limits.maxConnectionMs,
    keepAliveTimeout: limits.idleTimeoutMs,
    connectionsCheckingInterval: limits.headerTimeoutMs,
  })
  server.maxConnections = limits.maxConnections
  server.timeout = limits.idleTimeoutMs
  server.on('connection', (socket) => {
    // An address outside the list is closed before a byte is read. A socket that is already gone has no address.
    if (!options.allowedClients.has(socket.remoteAddress as string)) {
      options.onEvent({ kind: 'client_refused' })
      socket.destroy()
      return
    }
    const lifetime = setTimeout(() => { socket.destroy() }, limits.maxConnectionMs)
    socket.once('close', () => { clearTimeout(lifetime) })
  })
  const busy = new WeakSet<Socket>()
  // What either handler throws is a fault of this proxy, not an answer: the client's connection is
  // closed and the process goes on serving the others.
  server.on('connect', (request, client, head) => {
    // A tunnel asked for behind a request that is still being answered would be a second
    // destination connection on this client's, and its answer would go out ahead of the first:
    // the refusal is counted and the connection closed without one.
    if (busy.has(client as Socket)) {
      options.onEvent({ kind: 'refused', via: 'connect', reason: 'http_request_error' })
      client.destroy()
      return
    }
    // The socket of a CONNECT is the TCP socket the server accepted.
    tunnel(options, request, client as Socket, head).catch(() => { client.destroy() })
  })
  server.on('request', (request, response) => {
    forward(options, request, response, busy).catch(() => { request.socket.destroy() })
  })
  return server
}
