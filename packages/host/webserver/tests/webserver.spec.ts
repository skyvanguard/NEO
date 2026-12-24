/**
 * REAL-composition coverage: a test-only cordis.yml booted through the
 * vendored Loader mounts the webserver row, and every assertion observes the
 * user-visible HTTP surface of the running server (routing precedence, index
 * taps, fallback-seat semantics, per-request error containment, teardown).
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import type { IncomingHttpHeaders } from 'node:http'
import { connect } from 'node:net'
import { gunzipSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@neo/cordis'
import Loader from '@neo/cordis-plugin-loader'
import Include from '@neo/cordis-plugin-include'
import HttpServer, { acceptsGzip, matchesEtag } from '../src/index.ts'

let root: string | undefined
let context: Context | undefined

afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  if (root !== undefined) await rm(root, { recursive: true, force: true })
  root = undefined
})

/** Write a cordis.yml with one webserver row, then boot it through the real Loader. */
async function loadComposition(port = 0, compression?: boolean): Promise<Context> {
  root = await mkdtemp(join(tmpdir(), 'neo-webserver-loader-'))
  const configPath = join(root, 'cordis.yml')
  await writeFile(configPath, [
    "- name: '@neo/host-webserver'",
    '  config:',
    "    host: '127.0.0.1'",
    `    port: ${String(port)}`,
    ...compression === undefined ? [] : [`    compression: ${String(compression)}`],
    '',
  ].join('\n'))

  context = new Context()
  context.baseUrl = pathToFileURL(root).href + '/'
  await context.plugin(Loader)
  context.loader.builtins.include = Include
  const modules = new Map<string, unknown>([
    ['@neo/host-webserver', HttpServer],
  ])
  context.loader.internal = {
    version: 'v2',
    async import(specifier: string) {
      if (!modules.has(specifier)) throw new Error(`unexpected Loader import: ${specifier}`)
      return modules.get(specifier)
    },
  } as unknown as NonNullable<typeof context.loader.internal>
  await context.loader.create({
    name: 'cordis:include',
    config: { path: pathToFileURL(configPath).href },
  })
  await context.loader.await()
  return context
}

/** GET (by default) one path against the running server; returns status plus a body prefix. */
async function request(port: number, path: string, init?: RequestInit): Promise<{ status: number; body: string }> {
  const response = await fetch(`http://127.0.0.1:${String(port)}${path}`, init)
  return { status: response.status, body: (await response.text()).slice(0, 80) }
}

/** Open one raw upgrade request and return after the handler writes its response. */
async function upgrade(port: number, path: string): Promise<ReturnType<typeof connect>> {
  const socket = connect(port, '127.0.0.1')
  await once(socket, 'connect')
  const response = once(socket, 'data')
  socket.write([
    `GET ${path} HTTP/1.1`,
    `Host: 127.0.0.1:${String(port)}`,
    'Connection: Upgrade',
    'Upgrade: neo-test',
    '',
    '',
  ].join('\r\n'))
  const [data] = await response as [Buffer]
  expect(String(data)).toContain('101 Switching Protocols')
  return socket
}

describe('real Loader composition', () => {
  // Real-Loader composition resolves workspace packages through tsx at test
  // time; first resolution after the host/client program split is slow enough
  // to trip the default 5s budget on cold caches.
  it('serves registered routes, index taps, and the fallback-seat semantics', { timeout: 60_000 }, async () => {
    const loaded = await loadComposition()
    const unloaded = [...loaded.loader.entries()]
      .filter(entry => entry.fiber === undefined && !entry.disabled)
      .map(entry => entry.options.name)
    expect(unloaded).toEqual([])

    const server = loaded.webServer
    expect(server).toBeInstanceOf(HttpServer)
    const port = server.port
    expect(port).toBeGreaterThan(0)

    // Routing precedence: exact beats prefix, longest prefix wins, a prefix
    // route answers its own path, and routes own their method handling
    // (POST reaches a registered prefix; 405 is fallback-only semantics).
    server.register({ kind: 'exact', path: '/probe', handler: (_req, res) => { res.writeHead(200); res.end('EXACT') } })
    server.register({ kind: 'prefix', path: '/api', handler: (_req, res) => { res.writeHead(200); res.end('API') } })
    server.register({ kind: 'prefix', path: '/api/deep', handler: (_req, res) => { res.writeHead(200); res.end('DEEP') } })
    expect(await request(port, '/probe')).toMatchObject({ status: 200, body: 'EXACT' })
    expect(await request(port, '/api/anything')).toMatchObject({ status: 200, body: 'API' })
    expect(await request(port, '/api/deep/leaf')).toMatchObject({ status: 200, body: 'DEEP' })
    expect(await request(port, '/api')).toMatchObject({ status: 200, body: 'API' })
    expect(await request(port, '/api/anything', { method: 'POST' })).toMatchObject({ status: 200, body: 'API' })

    // Fallback seat: 404 while unclaimed; the owner answers everything no
    // named route matches; index taps are the owner's to apply; the seat
    // admits exactly one owner and the disposer releases it.
    expect((await request(port, '/no/such/route')).status).toBe(404)
    const untap = server.tapIndex(html => html.replace('<head>', '<head><script>window.__T__=1</script>'))
    expect(server.applyIndexTaps('<head></head>')).toContain('__T__')
    const releaseFallback = server.registerFallback((req, res) => {
      // Decode like a real static server would — a malformed %-escape throws
      // here, probing the webserver's per-request error containment.
      decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end(server.applyIndexTaps('<head></head><body>shell</body>'))
    })
    expect(() => server.registerFallback(() => {})).toThrow(/fallback already registered/)
    expect((await request(port, '/no/such/route')).body).toContain('__T__')
    untap()
    expect((await request(port, '/no/such/route')).body).not.toContain('__T__')
    expect((await request(port, '/no/such/route')).body).toContain('shell')

    // Per-request error containment: a malformed %-escape answers 400 and the
    // server keeps serving afterwards (no process-level failure path).
    expect((await request(port, '/%zz')).status).toBe(400)
    expect(await request(port, '/probe')).toMatchObject({ status: 200, body: 'EXACT' })

    // Duplicate (kind, path) is a misconfiguration and throws; the disposer
    // restores registrability (register/disposer symmetry).
    expect(() => server.register({ kind: 'exact', path: '/probe', handler: () => {} }))
      .toThrow(/duplicate exact route/)
    const disposeOnce = server.register({ kind: 'exact', path: '/once', handler: (_req, res) => { res.writeHead(200); res.end('ONCE') } })
    expect(await request(port, '/once')).toMatchObject({ status: 200, body: 'ONCE' })
    disposeOnce()
    expect((await request(port, '/once')).body).toContain('shell') // back to the fallback owner
    expect(() => server.register({ kind: 'exact', path: '/once', handler: () => {} })).not.toThrow()

    // Releasing the seat restores the unclaimed 404 and registrability.
    releaseFallback()
    expect((await request(port, '/no/such/route')).status).toBe(404)
    expect(() => server.registerFallback(() => {})).not.toThrow()

    // Upgrade routes match exact pathnames, reject duplicate ownership, and
    // become registrable again after disposal. The accepted socket stays open
    // so the teardown assertion also covers upgraded-connection ownership.
    let upgradedServerClosed = false
    const disposeUpgrade = server.registerUpgrade({
      path: '/events',
      handler: (_req, socket) => {
        socket.once('close', () => { upgradedServerClosed = true })
        socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: neo-test\r\n\r\n')
      },
    })
    expect(() => server.registerUpgrade({ path: '/events', handler: () => {} }))
      .toThrow(/duplicate upgrade route/)
    const upgraded = await upgrade(port, '/events?stream=mux')
    disposeUpgrade()
    expect(() => server.registerUpgrade({ path: '/events', handler: () => {} })).not.toThrow()

    // The webserver contains raw-socket errors even before an upgrade handler
    // has installed its protocol implementation.
    server.registerUpgrade({
      path: '/upgrade-error',
      handler: async (_req, socket) => {
        await Promise.resolve()
        socket.destroy(new Error('test upgrade transport failure'))
      },
    })
    const failedUpgrade = connect(port, '127.0.0.1')
    failedUpgrade.on('error', () => { /* The server-side reset is the fixture outcome. */ })
    await once(failedUpgrade, 'connect')
    const failedUpgradeClosed = once(failedUpgrade, 'close')
    failedUpgrade.write([
      'GET /upgrade-error HTTP/1.1',
      `Host: 127.0.0.1:${String(port)}`,
      'Connection: Upgrade',
      'Upgrade: neo-test',
      '',
      '',
    ].join('\r\n'))
    await failedUpgradeClosed
    expect(await request(port, '/probe')).toMatchObject({ status: 200, body: 'EXACT' })

    // Teardown closes both ordinary and upgraded sockets before it resolves.
    await loaded.fiber.dispose()
    expect(upgradedServerClosed).toBe(true)
    upgraded.destroy()
    await expect(request(port, '/probe')).rejects.toThrow()
  })

  it('fails the fiber when the port is already taken (fail-loud at activation)', { timeout: 60_000 }, async () => {
    const first = await loadComposition()
    const takenPort = first.webServer.port
    const firstRoot = root
    root = undefined // keep the first composition's files until the end

    let second: Context | undefined
    try {
      let failure: unknown
      try {
        await loadComposition(takenPort)
      } catch (error) {
        failure = error
      }
      second = context
      expect(String(failure)).toMatch(/failed to apply loader entry.*EADDRINUSE/)
    } finally {
      await second?.fiber.dispose()
      context = first
      if (root !== undefined) await rm(root, { recursive: true, force: true })
      root = firstRoot
    }
  })
})

/** What one raw exchange put on the wire. */
interface WireResponse {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
}

/**
 * One raw request. node:http adds no Accept-Encoding of its own and decodes
 * nothing, so the test sees the bytes and headers the server actually sent.
 */
function wire(port: number, path: string, acceptEncoding?: string, method = 'GET', ifNoneMatch?: string): Promise<WireResponse> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({
      host: '127.0.0.1', port, path, method,
      headers: {
        ...acceptEncoding === undefined ? {} : { 'accept-encoding': acceptEncoding },
        ...ifNoneMatch === undefined ? {} : { 'if-none-match': ifNoneMatch },
      },
    }, (response) => {
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => { chunks.push(chunk) })
      response.on('end', () => { resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) }) })
    })
    outgoing.on('error', reject)
    outgoing.end()
  })
}

describe('acceptsGzip', () => {
  it.each([
    ['gzip, deflate, br', true],
    ['GZIP', true],
    ['br;q=1.0, gzip;q=0.5', true],
    ['*', true],
    ['*;q=0, gzip', true],
    ['', false],
    ['identity', false],
    ['br, deflate', false],
    ['gzip;q=0', false],
    ['gzip;q=0.0, *', false],
    ['*, gzip;q=0', false],
    ['*;q=0', false],
    ['gzip;q=high', false],
  ])('reads %j as %s', (header, expected) => {
    expect(acceptsGzip(header)).toBe(expected)
  })
})

describe('matchesEtag', () => {
  it.each([
    ['W/"abc"', 'W/"abc"', true],
    ['"abc"', 'W/"abc"', true],
    ['W/"abc"', '"abc"', true],
    ['"x", W/"abc" , "y"', 'W/"abc"', true],
    ['', 'W/"abc"', false],
    ['W/"abd"', 'W/"abc"', false],
    ['abc', 'W/"abc"', false],
    ['"x", "y"', 'W/"abc"', false],
  ])('reads %j against %j as %s', (header, etag, expected) => {
    expect(matchesEtag(header, etag)).toBe(expected)
  })
})

describe('complete-body send', () => {
  const document = Buffer.from(JSON.stringify({
    rows: Array.from({ length: 400 }, (_, index) => ({ id: index, title: `row ${String(index)}` })),
  }))

  /** POST with a validator in hand: the one request shape `wire` does not build. */
  function post(port: number, path: string, ifNoneMatch: string): Promise<WireResponse> {
    return wire(port, path, 'gzip', 'POST', ifNoneMatch)
  }

  /** Boot a server whose exact routes each answer one fixed complete response through `send`. */
  async function serving(
    routes: Record<string, { status?: number; headers: Record<string, string>; body: Buffer }>, compression?: boolean,
  ): Promise<number> {
    const server = (await loadComposition(0, compression)).webServer
    for (const [path, { status = 200, headers, body }] of Object.entries(routes)) {
      server.register({ kind: 'exact', path, handler: (req, res) => server.send(req, res, status, headers, body) })
    }
    return server.port
  }

  it('gzip-codes a large text body for a request that admits it, and names both representations', { timeout: 60_000 }, async () => {
    const port = await serving({ '/doc': { headers: { 'content-type': 'application/json' }, body: document } })

    const coded = await wire(port, '/doc', 'gzip, deflate, br')
    expect(coded.status).toBe(200)
    expect(coded.headers['content-encoding']).toBe('gzip')
    expect(coded.headers.vary).toBe('accept-encoding')
    expect(coded.headers['content-type']).toBe('application/json')
    expect(Number(coded.headers['content-length'])).toBe(coded.body.byteLength)
    expect(coded.body.byteLength).toBeLessThan(document.byteLength / 2)
    expect(gunzipSync(coded.body).equals(document)).toBe(true)

    // No Accept-Encoding, and gzip refused outright: the identity bytes, still
    // marked as varying so a cache never hands the coded copy to this reader.
    for (const acceptEncoding of [undefined, 'gzip;q=0, br']) {
      const plain = await wire(port, '/doc', acceptEncoding)
      expect(plain.headers['content-encoding']).toBeUndefined()
      expect(plain.headers.vary).toBe('accept-encoding')
      expect(plain.body.equals(document)).toBe(true)
    }

    // HEAD describes the uncoded representation: nothing is coded to be thrown away.
    const head = await wire(port, '/doc', 'gzip', 'HEAD')
    expect(head.status).toBe(200)
    expect(head.headers['content-encoding']).toBeUndefined()
    expect(head.headers.vary).toBe('accept-encoding')
    expect(head.headers['content-type']).toBe('application/json')
  })

  it('leaves alone a body its owner already coded', { timeout: 60_000 }, async () => {
    const precoded = Buffer.alloc(4096, 3)
    const port = await serving({
      '/precoded': { headers: { 'content-type': 'text/javascript; charset=utf-8', 'content-encoding': 'br' }, body: precoded },
    })
    const got = await wire(port, '/precoded', 'gzip, br')
    expect(got.headers['content-encoding']).toBe('br')
    expect(got.headers.vary).toBeUndefined()
    expect(got.body.equals(precoded)).toBe(true)
  })

  it('answers 304 with the headers alone to a reader that already holds the validator', { timeout: 60_000 }, async () => {
    const port = await serving({
      '/bundle.js': {
        headers: { 'content-type': 'application/json', 'cache-control': 'no-cache', 'etag': 'W/"abc123"' },
        body: document,
      },
      '/tiny.js': {
        headers: { 'content-type': 'application/json', 'etag': 'W/"tiny"', 'content-length': '2' },
        body: Buffer.from('{}'),
      },
      '/gone.js': {
        status: 404,
        headers: { 'content-type': 'application/json', 'etag': 'W/"abc123"' },
        body: document,
      },
    })

    // First visit: the body, coded, with its validator.
    const first = await wire(port, '/bundle.js', 'gzip')
    expect(first.status).toBe(200)
    expect(first.headers.etag).toBe('W/"abc123"')
    expect(gunzipSync(first.body).equals(document)).toBe(true)

    // The validator named weakly, strongly, or among others: nothing to send.
    for (const ifNoneMatch of ['W/"abc123"', '"abc123"', '"stale", W/"abc123"']) {
      const again = await wire(port, '/bundle.js', 'gzip', 'GET', ifNoneMatch)
      expect(again.status, ifNoneMatch).toBe(304)
      expect(again.body.byteLength, ifNoneMatch).toBe(0)
      expect(again.headers.etag, ifNoneMatch).toBe('W/"abc123"')
      expect(again.headers['cache-control'], ifNoneMatch).toBe('no-cache')
      expect(again.headers.vary, ifNoneMatch).toBe('accept-encoding')
      expect(again.headers['content-encoding'], ifNoneMatch).toBeUndefined()
    }
    // A reader that sent no Accept-Encoding holds the same bytes uncoded: same answer.
    expect((await wire(port, '/bundle.js', undefined, 'GET', 'W/"abc123"')).status).toBe(304)

    // Another build's validator: the reader gets the body in hand.
    const stale = await wire(port, '/bundle.js', 'gzip', 'GET', 'W/"000000"')
    expect(stale.status).toBe(200)
    expect(gunzipSync(stale.body).equals(document)).toBe(true)

    // A body too small to code is conditional all the same, and has one
    // representation. The length its owner declared belongs to the body, not to a 304.
    const tiny = await wire(port, '/tiny.js', 'gzip', 'GET', 'W/"tiny"')
    expect(tiny.status).toBe(304)
    expect(tiny.headers.vary).toBeUndefined()
    expect(tiny.headers['content-length']).toBeUndefined()
    expect((await wire(port, '/tiny.js', 'gzip')).headers['content-length']).toBe('2')

    // HEAD is a read too; a write and a failure are not conditional, whatever validator they carry.
    expect((await wire(port, '/bundle.js', 'gzip', 'HEAD', 'W/"abc123"')).status).toBe(304)
    const written = await post(port, '/bundle.js', 'W/"abc123"')
    expect(written.status).toBe(200)
    expect(gunzipSync(written.body).equals(document)).toBe(true)
    const gone = await wire(port, '/gone.js', 'gzip', 'GET', 'W/"abc123"')
    expect(gone.status).toBe(404)
    expect(gunzipSync(gone.body).equals(document)).toBe(true)
  })

  it('sends as given what would not gain: small bodies and formats that are not text', { timeout: 60_000 }, async () => {
    const bytes = Buffer.alloc(4096, 7)
    const port = await serving({
      '/small': { headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') },
      '/zip': { headers: { 'content-type': 'application/zip' }, body: bytes },
      '/png': { headers: { 'content-type': 'image/png' }, body: bytes },
      '/events': { headers: { 'content-type': 'text/event-stream' }, body: bytes },
      '/untyped': { headers: {}, body: bytes },
    })
    for (const path of ['/small', '/zip', '/png', '/events', '/untyped']) {
      const got = await wire(port, path, 'gzip')
      expect(got.headers['content-encoding'], path).toBeUndefined()
      expect(got.headers.vary, path).toBeUndefined()
    }
    expect((await wire(port, '/small', 'gzip')).body.toString()).toBe('{"ok":true}')
    expect((await wire(port, '/zip', 'gzip')).body.equals(bytes)).toBe(true)
  })

  it('codes every text format it carries, keeps the status, and merges the owner\'s own headers', { timeout: 60_000 }, async () => {
    const text = Buffer.from('const value = 1\n'.repeat(200))
    const port = await serving({
      '/app.js': { headers: { 'content-type': 'text/javascript; charset=utf-8' }, body: text },
      '/app.css': { headers: { 'content-type': 'text/css; charset=utf-8', vary: 'origin' }, body: text },
      '/index.html': { headers: { 'content-type': 'text/html; charset=utf-8' }, body: text },
      '/icon.svg': { headers: { 'content-type': 'image/svg+xml' }, body: text },
      '/app.webmanifest': { headers: { 'content-type': 'application/manifest+json' }, body: text },
      '/failed': {
        status: 404,
        headers: { 'content-type': 'application/json', 'content-length': String(document.byteLength), 'cache-control': 'no-cache' },
        body: document,
      },
    })
    for (const path of ['/app.js', '/app.css', '/index.html', '/icon.svg', '/app.webmanifest']) {
      const got = await wire(port, path, 'gzip')
      expect(got.headers['content-encoding'], path).toBe('gzip')
      expect(gunzipSync(got.body).equals(text), path).toBe(true)
    }
    // A Vary the owner set is extended, never replaced.
    expect((await wire(port, '/app.css', 'gzip')).headers.vary).toBe('origin, accept-encoding')
    expect((await wire(port, '/app.css')).headers.vary).toBe('origin, accept-encoding')

    // The identity length an owner declared must not outlive the coding.
    const failed = await wire(port, '/failed', 'gzip')
    expect(failed.status).toBe(404)
    expect(failed.headers['cache-control']).toBe('no-cache')
    expect(Number(failed.headers['content-length'])).toBe(failed.body.byteLength)
    expect(gunzipSync(failed.body).equals(document)).toBe(true)
  })

  it('codes nothing when the deployment turns compression off', { timeout: 60_000 }, async () => {
    const port = await serving({ '/doc': { headers: { 'content-type': 'application/json' }, body: document } }, false)
    const got = await wire(port, '/doc', 'gzip, deflate, br')
    expect(got.headers['content-encoding']).toBeUndefined()
    expect(got.headers.vary).toBeUndefined()
    expect(got.body.equals(document)).toBe(true)
  })
})
