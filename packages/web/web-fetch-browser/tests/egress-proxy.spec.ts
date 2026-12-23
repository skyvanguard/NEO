import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import type { IncomingHttpHeaders, IncomingMessage, RequestListener } from 'node:http'
import { BlockList, Socket, connect as netConnect, createServer as createTcpServer } from 'node:net'
import type { AddressInfo, Server as TcpServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { PROXY_NAME, createEgressProxy, endToEndHeaders } from '../src/egress-proxy.ts'
import type { EgressEvent, EgressProxyLimits } from '../src/egress-proxy.ts'

/**
 * The proxy runs in-process against local TCP servers. Its policy is the real one, unchanged: the
 * "public" destinations are documentation addresses (203.0.113.0/24), which the injected connector
 * maps to a local server. No test adds an exception for a private address.
 */

const LOCAL = '127.0.0.1'
const PUBLIC = '203.0.113.10'

const limits: EgressProxyLimits = {
  maxConnections: 32,
  maxHeaderBytes: 16_384,
  headerTimeoutMs: 2_000,
  connectTimeoutMs: 2_000,
  idleTimeoutMs: 5_000,
  maxConnectionMs: 10_000,
  maxConnectionBytes: 1_000_000,
}

const cleanup: (() => Promise<void> | void)[] = []

afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

function listen(server: TcpServer): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, LOCAL, () => { resolve((server.address() as AddressInfo).port) })
  })
}

/** An HTTP server standing in for a public site. */
async function startOrigin(handler: RequestListener): Promise<number> {
  const server = createHttpServer(handler)
  cleanup.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  }))
  return await listen(server)
}

/** A TCP server standing in for whatever a tunnel leads to. */
async function startTcp(onSocket: (socket: Socket) => void): Promise<number> {
  const sockets = new Set<Socket>()
  const server = createTcpServer((socket) => {
    sockets.add(socket)
    socket.on('error', () => { /* the proxy closed its side */ })
    onSocket(socket)
  })
  cleanup.push(() => new Promise<void>((resolve) => {
    for (const socket of sockets) socket.destroy()
    server.close(() => { resolve() })
  }))
  return await listen(server)
}

/** A socket whose connection attempt never ends, as one to an address that drops every packet. */
function connectingForever(): Socket {
  return Object.assign(new Socket(), { connecting: true })
}

/** A port on which nothing listens. */
async function closedPort(): Promise<number> {
  const server = createTcpServer()
  const port = await listen(server)
  await new Promise<void>((resolve) => { server.close(() => { resolve() }) })
  return port
}

interface Proxy {
  readonly port: number
  readonly events: EgressEvent[]
  /** `address:port` of every connection the proxy opened, in order. */
  readonly connects: string[]
  /** Every host name the proxy resolved, in order. */
  readonly resolved: string[]
}

interface ProxySetup {
  /** `address:port` the policy allowed, to the local port that stands in for it, or a socket to hand out. */
  readonly routes?: Record<string, number | (() => Socket)>
  readonly names?: Record<string, readonly string[] | (() => Promise<readonly string[]>)>
  readonly limits?: Partial<EgressProxyLimits>
  readonly clients?: readonly string[]
  readonly denied?: readonly string[]
  readonly ports?: readonly number[]
}

async function startProxy(setup: ProxySetup = {}): Promise<Proxy> {
  const events: EgressEvent[] = []
  const connects: string[] = []
  const resolved: string[] = []
  const denied = new BlockList()
  for (const address of setup.denied ?? []) denied.addAddress(address, 'ipv4')
  const server = createEgressProxy({
    policy: { allowedPorts: new Set(setup.ports ?? [80, 443]), denied },
    resolve: async (host) => {
      resolved.push(host)
      const answer = setup.names?.[host]
      if (answer === undefined) throw new Error('ENOTFOUND')
      return typeof answer === 'function' ? await answer() : answer
    },
    connect: (address, port) => {
      const key = `${address}:${port}`
      connects.push(key)
      const route = setup.routes?.[key]
      if (route === undefined) throw new Error(`the proxy connected to ${key}, which no test expects`)
      return typeof route === 'function' ? route() : netConnect(route, LOCAL)
    },
    allowedClients: new Set(setup.clients ?? [LOCAL]),
    limits: { ...limits, ...setup.limits },
    onEvent: (event) => { events.push(event) },
  })
  cleanup.push(() => new Promise<void>((resolve) => {
    server.closeAllConnections()
    server.close(() => { resolve() })
  }))
  return { port: await listen(server), events, connects, resolved }
}

interface Answer {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: string
  /** False when the connection ended before the body did. */
  readonly complete: boolean
}

interface ProxyRequest {
  readonly method?: string
  readonly headers?: Record<string, string | string[]>
  readonly body?: string
}

/** Send one plain-HTTP proxy request the way a browser does: the absolute URL as the request target. */
function viaProxy(proxy: Proxy, target: string, options: ProxyRequest = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: LOCAL, port: proxy.port, method: options.method ?? 'GET', path: target, headers: options.headers, agent: false }, (reply: IncomingMessage) => {
      const chunks: Buffer[] = []
      reply.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      reply.on('error', () => { /* a cut body is reported through `complete` */ })
      reply.once('close', () => {
        resolve({ status: reply.statusCode as number, headers: reply.headers, body: Buffer.concat(chunks).toString('utf8'), complete: reply.complete })
      })
    })
    request.once('error', reject)
    request.end(options.body)
  })
}

/** Write bytes to the proxy and collect everything it sends until it closes the connection. */
function raw(proxy: Proxy, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(proxy.port, LOCAL)
    const chunks: Buffer[] = []
    socket.on('data', (chunk) => { chunks.push(chunk) })
    socket.once('error', reject)
    socket.once('close', () => { resolve(Buffer.concat(chunks).toString('latin1')) })
    socket.write(payload)
  })
}

interface Tunnel {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly socket: Socket
}

/** Ask the proxy for a tunnel, the way a browser does for an `https:` URL. */
function connectVia(proxy: Proxy, target: string): Promise<Tunnel> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: LOCAL, port: proxy.port, method: 'CONNECT', path: target, agent: false })
    request.once('connect', (reply, socket, head) => {
      socket.on('error', () => { /* the proxy closed the tunnel */ })
      // Bytes of the tunnel that arrived in the same packet as the proxy's answer.
      socket.unshift(head)
      cleanup.push(() => { socket.destroy() })
      resolve({ status: reply.statusCode as number, headers: reply.headers, socket })
    })
    request.once('error', reject)
    request.end()
  })
}

const closed = (socket: Socket): Promise<void> => new Promise((resolve) => {
  if (socket.destroyed) resolve()
  else socket.once('close', () => { resolve() })
})

/** Collect what a tunnel's client side receives until the other side ends it. */
const received = (socket: Socket): Promise<string> => new Promise((resolve) => {
  const chunks: Buffer[] = []
  socket.on('data', (chunk: Buffer) => { chunks.push(chunk) })
  socket.once('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
})

async function until(condition: () => boolean): Promise<void> {
  for (let waited = 0; !condition(); waited += 5) {
    if (waited > 4_000) throw new Error('the condition never held')
    await sleep(5)
  }
}

const refusal = (reason: string): string => `${PROXY_NAME}; error=${reason}`

describe('end-to-end headers', () => {
  it('drops the hop-by-hop headers, the ones Connection names, and the ones the caller replaces', () => {
    expect(endToEndHeaders([
      'Host', 'a.test',
      'Accept', 'text/html',
      'Connection', 'keep-alive, X-Drop , x-also',
      'X-Drop', '1',
      'X-ALSO', '2',
      'Keep-Alive', 'timeout=5',
      'Proxy-Authorization', 'Basic x',
      'Proxy-Authenticate', 'Basic',
      'Proxy-Connection', 'keep-alive',
      'TE', 'trailers',
      'Trailer', 'X-T',
      'Transfer-Encoding', 'chunked',
      'Upgrade', 'websocket',
      'Expect', '100-continue',
      'Set-Cookie', 'a=1',
      'Set-Cookie', 'b=2',
    ], new Set(['host', 'expect']))).toEqual(['Accept', 'text/html', 'Set-Cookie', 'a=1', 'Set-Cookie', 'b=2'])
  })

  it('keeps everything else, in order', () => {
    expect(endToEndHeaders(['Host', 'a.test', 'Expect', 'x'], new Set())).toEqual(['Host', 'a.test', 'Expect', 'x'])
    expect(endToEndHeaders([], new Set())).toEqual([])
  })
})

describe('a plain-HTTP request through the proxy', () => {
  it('reaches the address the name resolved to, as a new request with the target as its Host', async () => {
    const seen: { method: string | undefined; url: string | undefined; headers: IncomingHttpHeaders }[] = []
    const origin = await startOrigin((request, response) => {
      seen.push({ method: request.method, url: request.url, headers: request.headers })
      response.writeHead(200, { 'content-type': 'text/html', 'x-origin': 'yes' })
      response.end('<p>public page</p>')
    })
    const proxy = await startProxy({ names: { 'public.test': [PUBLIC] }, routes: { [`${PUBLIC}:80`]: origin } })

    const answer = await viaProxy(proxy, 'http://Public.Test/a/b?c=d#fragment', {
      headers: { 'host': 'elsewhere.test', 'accept': 'text/html', 'proxy-authorization': 'Basic c2VjcmV0', 'proxy-connection': 'keep-alive', 'connection': 'x-hop', 'x-hop': '1' },
    })

    expect(answer).toMatchObject({ status: 200, body: '<p>public page</p>', complete: true })
    expect(answer.headers['x-origin']).toBe('yes')
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'GET', url: '/a/b?c=d' })
    expect(seen[0]?.headers).toMatchObject({ host: 'public.test', accept: 'text/html', connection: 'close' })
    expect(seen[0]?.headers).not.toHaveProperty('proxy-authorization')
    expect(seen[0]?.headers).not.toHaveProperty('proxy-connection')
    expect(seen[0]?.headers).not.toHaveProperty('x-hop')
    expect(proxy.resolved).toEqual(['public.test'])
    expect(proxy.connects).toEqual([`${PUBLIC}:80`])
    await until(() => proxy.events.length === 1)
    expect(proxy.events[0]).toMatchObject({ kind: 'served', via: 'http', port: 80, bytes: 18 })
  })

  it('carries a request body up and a chunked answer with repeated headers down', async () => {
    const origin = await startOrigin((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      request.on('end', () => {
        response.writeHead(201, 'Made', [['set-cookie', 'a=1'], ['set-cookie', 'b=2'], ['content-type', 'text/plain']])
        response.write(`${request.method} ${Buffer.concat(chunks).toString('utf8')}`)
        response.end(' done')
      })
    })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin } })

    const answer = await viaProxy(proxy, `http://${PUBLIC}/submit`, { method: 'POST', headers: { 'content-type': 'text/plain', 'expect': '100-continue' }, body: 'the body' })

    expect(answer).toMatchObject({ status: 201, body: 'POST the body done', complete: true })
    expect(answer.headers['set-cookie']).toEqual(['a=1', 'b=2'])
    expect(proxy.resolved).toEqual([])
  })

  it.each([
    ['chunks on a method that usually has no body', ['Transfer-Encoding: chunked'], '5\r\nhello\r\n0\r\n\r\n'],
    ['a length the client asked to have removed', ['Content-Length: 5', 'Connection: content-length'], 'hello'],
  ])('frames a body sent as %s, so that the destination reads one request', async (_case, framing, body) => {
    const seen: string[] = []
    const origin = await startOrigin((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      request.on('end', () => {
        seen.push(`${request.method} ${request.url} [${Buffer.concat(chunks).toString('utf8')}]`)
        response.end('ok')
      })
    })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin } })

    const answer = await raw(proxy, [`DELETE http://${PUBLIC}/item HTTP/1.1`, `Host: ${PUBLIC}`, ...framing, 'Connection: close', '', body].join('\r\n'))

    expect(answer.startsWith('HTTP/1.1 200 OK')).toBe(true)
    expect(seen).toEqual(['DELETE /item [hello]'])
  })

  it('serves one request at a time on a connection: a second sent before the answer is refused and opens nothing', async () => {
    const origin = await startOrigin((_request, response) => {
      setTimeout(() => { response.end('first') }, 60)
    })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin } })
    const one = `GET http://${PUBLIC}/one HTTP/1.1\r\nHost: ${PUBLIC}\r\n\r\n`

    const answer = await raw(proxy, `${one}${one}`)

    expect(answer.match(/HTTP\/1\.1 \d{3}/g)).toEqual(['HTTP/1.1 200', 'HTTP/1.1 400'])
    expect(answer).toContain(refusal('http_request_error'))
    expect(proxy.connects).toEqual([`${PUBLIC}:80`])
  })

  it('closes a connection that asks for a tunnel while its request is still being answered', async () => {
    const origin = await startOrigin((_request, response) => {
      setTimeout(() => { response.end('first') }, 60)
    })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin, [`${PUBLIC}:443`]: origin } })

    const answer = await raw(proxy, `GET http://${PUBLIC}/one HTTP/1.1\r\nHost: ${PUBLIC}\r\n\r\nCONNECT ${PUBLIC}:443 HTTP/1.1\r\nHost: ${PUBLIC}:443\r\n\r\n`)

    expect(answer).not.toContain('Connection Established')
    expect(proxy.connects).toEqual([`${PUBLIC}:80`])
    expect(proxy.events).toContainEqual({ kind: 'refused', via: 'connect', reason: 'http_request_error' })
  })

  it('closes the destination\'s side of the pending request with that connection', async () => {
    let destination: Socket | undefined
    const origin = await startTcp((socket) => {
      // Reading is what lets this side see the proxy close the connection. It never answers.
      socket.resume()
      destination = socket
    })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin, [`${PUBLIC}:443`]: origin } })
    const socket = netConnect(proxy.port, LOCAL)
    socket.on('error', () => { /* the proxy closed the connection */ })
    socket.write(`GET http://${PUBLIC}/silent HTTP/1.1\r\nHost: ${PUBLIC}\r\n\r\n`)
    await until(() => destination !== undefined)

    // The client keeps its side open: only the proxy's refusal ends the connection to the destination.
    socket.write(`CONNECT ${PUBLIC}:443 HTTP/1.1\r\nHost: ${PUBLIC}:443\r\n\r\n`)

    await closed(destination as Socket)
    expect(proxy.connects).toEqual([`${PUBLIC}:80`])
  })

  it('takes the next request on the same connection once the first is answered', async () => {
    const origin = await startOrigin((request, response) => { response.end(`answer to ${request.url}`) })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin } })
    const socket = netConnect(proxy.port, LOCAL)
    cleanup.push(() => { socket.destroy() })
    let seen = ''
    socket.on('data', (chunk: Buffer) => { seen += chunk.toString('latin1') })

    socket.write(`GET http://${PUBLIC}/one HTTP/1.1\r\nHost: ${PUBLIC}\r\n\r\n`)
    await until(() => seen.includes('answer to /one'))
    socket.write(`GET http://${PUBLIC}/two HTTP/1.1\r\nHost: ${PUBLIC}\r\n\r\n`)
    await until(() => seen.includes('answer to /two'))

    expect(seen.match(/HTTP\/1\.1 \d{3}/g)).toEqual(['HTTP/1.1 200', 'HTTP/1.1 200'])
  })

  it('closes the destination\'s side when the client connection closes before the answer', async () => {
    let destination: Socket | undefined
    const origin = await startTcp((socket) => {
      // Reading is what lets this side see the proxy close the connection.
      socket.resume()
      destination = socket
    })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin } })
    const socket = netConnect(proxy.port, LOCAL)
    socket.write(`GET http://${PUBLIC}/silent HTTP/1.1\r\nHost: ${PUBLIC}\r\n\r\n`)
    await until(() => destination !== undefined)

    socket.destroy()

    await closed(destination as Socket)
  })

  it('does not follow a redirect: the answer goes back as it is, and the next request is judged on its own', async () => {
    const origin = await startOrigin((_request, response) => {
      response.writeHead(302, { location: 'http://192.168.1.10:8080/admin' })
      response.end()
    })
    const proxy = await startProxy({ names: { 'public.test': [PUBLIC] }, routes: { [`${PUBLIC}:80`]: origin } })

    const first = await viaProxy(proxy, 'http://public.test/')
    expect(first.status).toBe(302)
    expect(first.headers.location).toBe('http://192.168.1.10:8080/admin')

    const followed = await viaProxy(proxy, first.headers.location as string)
    expect(followed.status).toBe(403)
    expect(proxy.connects).toEqual([`${PUBLIC}:80`])
  })

  it.each([
    ['a loopback address', 'http://127.0.0.1/', 'destination_ip_prohibited'],
    ['a loopback address on an allowed port', 'http://127.0.0.1:443/', 'destination_ip_prohibited'],
    ['localhost', 'http://localhost/', 'destination_ip_prohibited'],
    ['the cloud metadata address', 'http://169.254.169.254/latest/meta-data/', 'destination_ip_prohibited'],
    ['an address on the local network', 'http://192.168.1.10/', 'destination_ip_prohibited'],
    ['a 10.x address', 'http://10.0.0.1/', 'destination_ip_prohibited'],
    ['a 172.16.x address', 'http://172.16.0.1/', 'destination_ip_prohibited'],
    ['an address in the shared range a tailnet uses', 'http://100.100.100.100/', 'destination_ip_prohibited'],
    ['an IPv4 literal written in hexadecimal', 'http://0x7f.0.0.1/', 'destination_ip_prohibited'],
    ['an IPv4 literal written as one number', 'http://2130706433/', 'destination_ip_prohibited'],
    ['the IPv6 loopback address', 'http://[::1]/', 'destination_ip_prohibited'],
    ['a unique-local IPv6 address', 'http://[fd7a:115c:a1e0::1]/', 'destination_ip_prohibited'],
    ['an IPv4-mapped IPv6 loopback address', 'http://[::ffff:127.0.0.1]/', 'destination_ip_prohibited'],
    ['a public IPv6 address', 'http://[2606:4700:4700::1111]/', 'destination_ip_unroutable'],
    ['a public name that resolves to a private address', 'http://rebound.test/', 'destination_ip_prohibited'],
    ['a name with one private address among public ones', 'http://mixed.test/', 'destination_ip_prohibited'],
    ['the machine\'s own public address', 'http://203.0.113.50/', 'destination_ip_prohibited'],
    ['a name that does not resolve', 'http://missing.test/', 'dns_error'],
    ['a port other than the allowed ones', 'http://public.test:8080/', 'http_request_denied'],
    ['the proxy\'s own port on a public address', `http://${PUBLIC}:3128/`, 'http_request_denied'],
  ])('refuses %s with 403 and opens no connection', async (_label, target, reason) => {
    const proxy = await startProxy({
      names: { 'public.test': [PUBLIC], 'localhost': ['127.0.0.1'], 'rebound.test': ['10.0.0.5'], 'mixed.test': [PUBLIC, '192.168.1.1'] },
      denied: ['203.0.113.50'],
    })

    const answer = await viaProxy(proxy, target)

    expect(answer.status).toBe(403)
    expect(answer.headers['proxy-status']).toBe(refusal(reason))
    expect(answer.body).toBe(`The egress proxy refused this request (${reason}).\n`)
    expect(proxy.connects).toEqual([])
    expect(proxy.events).toEqual([{ kind: 'refused', via: 'http', reason }])
  })

  it.each([
    ['a path, as if the proxy were a web server', '/index.html'],
    ['an https URL in a plain request', 'https://public.test/'],
    ['a URL with credentials', 'http://user:secret@public.test/'],
    ['a URL of another scheme', 'ftp://public.test/file'],
  ])('answers 400 to %s', async (_label, target) => {
    const proxy = await startProxy({ names: { 'public.test': [PUBLIC] } })

    const answer = await viaProxy(proxy, target)

    expect(answer.status).toBe(400)
    expect(answer.headers['proxy-status']).toBe(refusal('http_request_error'))
    expect(proxy.resolved).toEqual([])
    expect(proxy.connects).toEqual([])
  })

  it('answers 502 when the destination refuses the connection', async () => {
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: await closedPort() } })

    const answer = await viaProxy(proxy, `http://${PUBLIC}/`)

    expect(answer.status).toBe(502)
    expect(answer.headers['proxy-status']).toBe(refusal('connection_refused'))
    expect(proxy.events).toEqual([{ kind: 'refused', via: 'http', reason: 'connection_refused' }])
  })

  it('answers 504 when the destination does not accept the connection in time', async () => {
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: connectingForever }, limits: { connectTimeoutMs: 40 } })

    const answer = await viaProxy(proxy, `http://${PUBLIC}/`)

    expect(answer.status).toBe(504)
    expect(answer.headers['proxy-status']).toBe(refusal('connection_timeout'))
  })

  it('answers 502 for a status code no response may carry, which would otherwise end the proxy process', async () => {
    const origin = await startTcp((socket) => {
      socket.once('data', () => { socket.write('HTTP/1.1 099 Odd\r\nContent-Length: 2\r\n\r\nno') })
    })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin } })

    const answer = await viaProxy(proxy, `http://${PUBLIC}/`)

    expect(answer.status).toBe(502)
    expect(answer.headers['proxy-status']).toBe(refusal('http_protocol_error'))
    expect(answer.body).not.toContain('no')
    expect(proxy.events).toEqual([{ kind: 'refused', via: 'http', reason: 'http_protocol_error' }])
  })

  it('passes on an answer whose reason phrase holds a control character, without the phrase', async () => {
    const origin = await startTcp((socket) => {
      socket.once('data', () => { socket.end('HTTP/1.1 200 O\u0001K\r\nContent-Length: 2\r\n\r\nok') })
    })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin } })

    const answer = await viaProxy(proxy, `http://${PUBLIC}/`)

    expect(answer.status).toBe(200)
    expect(answer.body).toBe('ok')
    expect(answer.complete).toBe(true)
  })

  it('does not present an answer the destination cut short as a complete one', async () => {
    const origin = await startTcp((socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nContent-Length: 1000\r\nContent-Type: text/html\r\n\r\n<p>only the start')
        setTimeout(() => { socket.destroy() }, 20)
      })
    })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin } })

    const answer = await viaProxy(proxy, `http://${PUBLIC}/`)

    expect(answer.status).toBe(200)
    expect(answer.complete).toBe(false)
    expect(answer.body).toBe('<p>only the start')
  })

  it('cuts an answer that passes the byte cap', async () => {
    const origin = await startOrigin((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/html' })
      // A start under the cap, so that the answer has begun when the rest passes it.
      response.write('x'.repeat(10_000))
      setTimeout(() => { response.end('x'.repeat(190_000)) }, 30)
    })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin }, limits: { maxConnectionBytes: 50_000 } })

    const answer = await viaProxy(proxy, `http://${PUBLIC}/`)

    expect(answer.status).toBe(200)
    expect(answer.complete).toBe(false)
    expect(answer.body.length).toBeLessThan(200_000)
  })

  it('opens no connection for a client that left while the name was being resolved', async () => {
    let release: (addresses: readonly string[]) => void = () => {}
    const pending = new Promise<readonly string[]>((resolve) => { release = resolve })
    const proxy = await startProxy({ names: { 'slow.test': () => pending } })

    const socket = netConnect(proxy.port, LOCAL)
    socket.write('GET http://slow.test/ HTTP/1.1\r\nHost: slow.test\r\n\r\n')
    await until(() => proxy.resolved.length === 1)
    socket.destroy()
    await sleep(30)
    release([PUBLIC])
    await sleep(30)

    expect(proxy.connects).toEqual([])
  })
})

describe('a CONNECT through the proxy', () => {
  it('opens a tunnel to the address the name resolved to and carries bytes both ways', async () => {
    const echo = await startTcp((socket) => { socket.on('data', (chunk) => { socket.write(`echo:${chunk.toString('utf8')}`) }) })
    const proxy = await startProxy({ names: { 'public.test': [PUBLIC] }, routes: { [`${PUBLIC}:443`]: echo } })

    const tunnel = await connectVia(proxy, 'public.test:443')
    expect(tunnel.status).toBe(200)
    const reply = new Promise<string>((resolve) => { tunnel.socket.once('data', (chunk: Buffer) => { resolve(chunk.toString('utf8')) }) })
    tunnel.socket.write('hello')

    expect(await reply).toBe('echo:hello')
    expect(proxy.connects).toEqual([`${PUBLIC}:443`])
    tunnel.socket.destroy()
    await until(() => proxy.events.length === 1)
    expect(proxy.events[0]).toMatchObject({ kind: 'served', via: 'connect', port: 443, bytes: 15 })
  })

  it('resolves the name once and connects to that answer, whatever the name resolves to afterwards', async () => {
    const echo = await startTcp((socket) => { socket.end('reached the checked address') })
    const answers = [[PUBLIC], ['127.0.0.1'], ['10.0.0.5']]
    const proxy = await startProxy({
      names: { 'rebinding.test': () => Promise.resolve(answers.shift() as string[]) },
      routes: { [`${PUBLIC}:443`]: echo },
    })

    const first = await connectVia(proxy, 'rebinding.test:443')
    expect(first.status).toBe(200)
    expect(await received(first.socket)).toBe('reached the checked address')
    expect(proxy.resolved).toEqual(['rebinding.test'])
    expect(proxy.connects).toEqual([`${PUBLIC}:443`])

    // The next request for the same name is checked afresh, and the private answer refuses it.
    const second = await connectVia(proxy, 'rebinding.test:443')
    expect(second.status).toBe(403)
    expect(proxy.connects).toEqual([`${PUBLIC}:443`])
  })

  it('passes on the bytes a client sent in the same packet as the request', async () => {
    const echo = await startTcp((socket) => { socket.on('data', (chunk) => { socket.end(`got:${chunk.toString('utf8')}`) }) })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:443`]: echo } })

    const answer = await raw(proxy, `CONNECT ${PUBLIC}:443 HTTP/1.1\r\nHost: ${PUBLIC}:443\r\n\r\nearly bytes`)

    expect(answer).toBe('HTTP/1.1 200 Connection Established\r\n\r\ngot:early bytes')
  })

  it.each([
    ['a loopback address', '127.0.0.1:443', 'destination_ip_prohibited'],
    ['localhost', 'localhost:443', 'destination_ip_prohibited'],
    ['the cloud metadata address', '169.254.169.254:80', 'destination_ip_prohibited'],
    ['an address on the local network', '192.168.1.10:443', 'destination_ip_prohibited'],
    ['a 10.x address', '10.0.0.1:443', 'destination_ip_prohibited'],
    ['a 172.16.x address', '172.16.0.1:443', 'destination_ip_prohibited'],
    ['an address in the shared range a tailnet uses', '100.100.100.100:443', 'destination_ip_prohibited'],
    ['the IPv6 loopback address', '[::1]:443', 'destination_ip_prohibited'],
    ['a unique-local IPv6 address', '[fd7a:115c:a1e0::1]:443', 'destination_ip_prohibited'],
    ['a public IPv6 address', '[2606:4700:4700::1111]:443', 'destination_ip_unroutable'],
    ['a public name that resolves to a private address', 'rebound.test:443', 'destination_ip_prohibited'],
    ['a name that does not resolve', 'missing.test:443', 'dns_error'],
    ['the SSH port', 'public.test:22', 'http_request_denied'],
    ['an alternative web port', 'public.test:8080', 'http_request_denied'],
    ['a database port on a public address', `${PUBLIC}:5432`, 'http_request_denied'],
  ])('refuses %s with 403 and opens no connection', async (_label, target, reason) => {
    const proxy = await startProxy({ names: { 'public.test': [PUBLIC], 'localhost': ['127.0.0.1'], 'rebound.test': ['10.0.0.5'] } })

    const tunnel = await connectVia(proxy, target)

    expect(tunnel.status).toBe(403)
    expect(tunnel.headers['proxy-status']).toBe(refusal(reason))
    await closed(tunnel.socket)
    expect(proxy.connects).toEqual([])
    expect(proxy.events).toEqual([{ kind: 'refused', via: 'connect', reason }])
  })

  it.each([
    ['no port', 'public.test'],
    ['a URL', 'http://public.test:443/'],
    ['an address with a zone', '[fe80::1%25eth0]:443'],
    ['port 0', 'public.test:0'],
  ])('answers 400 to a target with %s', async (_label, target) => {
    const proxy = await startProxy({ names: { 'public.test': [PUBLIC] } })

    const answer = await raw(proxy, `CONNECT ${target} HTTP/1.1\r\nHost: public.test\r\n\r\n`)

    expect(answer).toBe(`HTTP/1.1 400 Bad Request\r\nProxy-Status: ${refusal('http_request_error')}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
    expect(proxy.resolved).toEqual([])
    expect(proxy.connects).toEqual([])
  })

  it('answers 502 when the destination refuses the connection', async () => {
    const proxy = await startProxy({ routes: { [`${PUBLIC}:443`]: await closedPort() } })

    const tunnel = await connectVia(proxy, `${PUBLIC}:443`)

    expect(tunnel.status).toBe(502)
    expect(tunnel.headers['proxy-status']).toBe(refusal('connection_refused'))
  })

  it('answers 504 when the destination does not accept the connection in time', async () => {
    const proxy = await startProxy({ routes: { [`${PUBLIC}:443`]: connectingForever }, limits: { connectTimeoutMs: 40 } })

    const tunnel = await connectVia(proxy, `${PUBLIC}:443`)

    expect(tunnel.status).toBe(504)
    expect(tunnel.headers['proxy-status']).toBe(refusal('connection_timeout'))
  })

  it('delivers what the destination sent last before it closes the tunnel', async () => {
    const origin = await startTcp((socket) => { socket.end('x'.repeat(300_000)) })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:443`]: origin } })

    const tunnel = await connectVia(proxy, `${PUBLIC}:443`)

    expect(await received(tunnel.socket)).toHaveLength(300_000)
  })

  it('closes the destination\'s side when the client leaves', async () => {
    let upstreamClosed = false
    const origin = await startTcp((socket) => { socket.once('close', () => { upstreamClosed = true }) })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:443`]: origin } })

    const tunnel = await connectVia(proxy, `${PUBLIC}:443`)
    tunnel.socket.destroy()

    await until(() => upstreamClosed)
  })

  it('closes the destination\'s side when the client resets the connection', async () => {
    let upstreamClosed = false
    const origin = await startTcp((socket) => { socket.once('close', () => { upstreamClosed = true }) })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:443`]: origin } })

    const tunnel = await connectVia(proxy, `${PUBLIC}:443`)
    tunnel.socket.resetAndDestroy()

    await until(() => upstreamClosed)
  })

  it('closes a tunnel that passes the byte cap', async () => {
    const origin = await startTcp((socket) => { socket.write('x'.repeat(200_000)) })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:443`]: origin }, limits: { maxConnectionBytes: 50_000 } })

    const tunnel = await connectVia(proxy, `${PUBLIC}:443`)
    let seen = 0
    tunnel.socket.on('data', (chunk: Buffer) => { seen += chunk.length })
    await closed(tunnel.socket)

    expect(seen).toBeLessThan(200_000)
  })

  it('closes a tunnel nothing has passed through for the idle time', async () => {
    const origin = await startTcp(() => { /* accepts and stays silent */ })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:443`]: origin }, limits: { idleTimeoutMs: 60 } })

    const tunnel = await connectVia(proxy, `${PUBLIC}:443`)
    const startedAt = performance.now()
    await closed(tunnel.socket)

    expect(performance.now() - startedAt).toBeLessThan(3_000)
  })

  it('opens no connection for a client the idle time closed while the name was being resolved', async () => {
    let release: (addresses: readonly string[]) => void = () => {}
    const pending = new Promise<readonly string[]>((resolve) => { release = resolve })
    const proxy = await startProxy({ names: { 'slow.test': () => pending }, limits: { idleTimeoutMs: 40 } })

    const socket = netConnect(proxy.port, LOCAL)
    socket.on('error', () => { /* closed by the proxy */ })
    socket.resume()
    socket.write('CONNECT slow.test:443 HTTP/1.1\r\nHost: slow.test:443\r\n\r\n')
    await closed(socket)
    release([PUBLIC])
    await sleep(30)

    expect(proxy.resolved).toEqual(['slow.test'])
    expect(proxy.connects).toEqual([])
  })

  it('closes the connection it opened for a client that left while the name was being resolved', async () => {
    let release: (addresses: readonly string[]) => void = () => {}
    const pending = new Promise<readonly string[]>((resolve) => { release = resolve })
    let upstreamClosed = false
    const origin = await startTcp((socket) => { socket.once('close', () => { upstreamClosed = true }) })
    const proxy = await startProxy({ names: { 'slow.test': () => pending }, routes: { [`${PUBLIC}:443`]: origin } })

    const socket = netConnect(proxy.port, LOCAL)
    socket.write('CONNECT slow.test:443 HTTP/1.1\r\nHost: slow.test:443\r\n\r\n')
    await until(() => proxy.resolved.length === 1)
    socket.destroy()
    await sleep(30)
    release([PUBLIC])

    await until(() => upstreamClosed)
  })
})

describe('who may use the proxy, and for how long', () => {
  it('closes a connection from an address that is not the browser\'s without answering', async () => {
    const proxy = await startProxy({ clients: ['203.0.113.200'], names: { 'public.test': [PUBLIC] } })

    const answer = await raw(proxy, 'GET http://public.test/ HTTP/1.1\r\nHost: public.test\r\n\r\n')

    expect(answer).toBe('')
    expect(proxy.events).toEqual([{ kind: 'client_refused' }])
    expect(proxy.resolved).toEqual([])
  })

  it('accepts no more connections than its limit', async () => {
    const proxy = await startProxy({ limits: { maxConnections: 1 } })
    const first = netConnect(proxy.port, LOCAL)
    cleanup.push(() => { first.destroy() })
    await new Promise<void>((resolve) => { first.once('connect', () => { resolve() }) })
    // The server counts the first connection once it has accepted it.
    await sleep(30)

    const second = netConnect(proxy.port, LOCAL)
    second.on('error', () => { /* reset by the proxy */ })
    await closed(second)

    expect(first.destroyed).toBe(false)
  })

  it('closes a connection that has lived for the longest time allowed, whatever passes through it', async () => {
    let upstreamClosed = false
    const origin = await startTcp((socket) => {
      socket.once('close', () => { upstreamClosed = true })
      // Traffic every few milliseconds: the idle time never runs out.
      const ticking = setInterval(() => { socket.write('.') }, 10)
      socket.once('close', () => { clearInterval(ticking) })
    })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:443`]: origin }, limits: { maxConnectionMs: 150, headerTimeoutMs: 100, idleTimeoutMs: 100 } })

    const tunnel = await connectVia(proxy, `${PUBLIC}:443`)
    tunnel.socket.resume()
    const startedAt = performance.now()
    await closed(tunnel.socket)

    expect(performance.now() - startedAt).toBeLessThan(3_000)
    await until(() => upstreamClosed)
  })

  it('closes the client\'s connection, and keeps serving, when a handler fails', async () => {
    // No route for this address: the connector of these tests throws, as a fault inside the proxy would.
    const origin = await startOrigin((_request, response) => { response.end('still serving') })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin } })

    expect(await raw(proxy, 'GET http://203.0.113.99/ HTTP/1.1\r\nHost: 203.0.113.99\r\n\r\n')).toBe('')
    expect(await raw(proxy, 'CONNECT 203.0.113.99:443 HTTP/1.1\r\nHost: 203.0.113.99:443\r\n\r\n')).toBe('')

    expect((await viaProxy(proxy, `http://${PUBLIC}/`)).body).toBe('still serving')
  })

  it('refuses a request that hides a second one behind two lengths', async () => {
    const origin = await startOrigin((_request, response) => { response.end('reached') })
    const proxy = await startProxy({ routes: { [`${PUBLIC}:80`]: origin } })

    const answer = await raw(proxy, [
      `POST http://${PUBLIC}/ HTTP/1.1`,
      `Host: ${PUBLIC}`,
      'Content-Length: 4',
      'Transfer-Encoding: chunked',
      '',
      '0',
      '',
      `GET http://${PUBLIC}/hidden HTTP/1.1`,
      `Host: ${PUBLIC}`,
      '',
      '',
    ].join('\r\n'))

    expect(answer.startsWith('HTTP/1.1 400 Bad Request')).toBe(true)
    expect(proxy.connects).toEqual([])
  })
})
