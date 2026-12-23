import { lookup } from 'node:dns/promises'
import { symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { RequestListener } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@neo/cordis'
import WebRuntime, { WebError } from '@neo/web'
import * as browserPlugin from '@neo/web-fetch-browser'
import { BROWSER_FETCH_PROVIDER_ID, BrowserFetchProvider } from '@neo/web-fetch-browser'
import type { BrowserFetchLimits } from '@neo/web-fetch-browser'
import { HEADER_STATUS, HEADER_TRUNCATED, HEADER_URL, MAX_FAILURE_BYTES } from '../src/render-protocol.ts'
import { RenderError } from '../src/renderer.ts'
import type { RenderedPage } from '../src/renderer.ts'
import { HAS_UNIX_SOCKETS, listenOn, socketDirectory, startService } from './support.ts'
import type { RenderFunction } from './support.ts'

// The provider's address check resolves host names; the tests decide what they resolve to.
vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }))
const lookupMock = vi.mocked(lookup as unknown as (host: string, options: { all: true }) => Promise<{ address: string; family: number }[]>)

/** A URL whose host is a public address literal, so no test needs a name resolved unless it says so. */
const PAGE = 'https://203.0.113.10/app'

const rendered = (overrides: Partial<RenderedPage> = {}): RenderedPage => ({ url: PAGE, statusCode: 200, html: '<html><body><p>built by a script</p></body></html>', ...overrides })

/** Run a failing fetch and return the error it threw. */
async function errorOf(promise: Promise<unknown>): Promise<WebError> {
  const error = await promise.then(() => undefined, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(WebError)
  return error as WebError
}

describe.skipIf(!HAS_UNIX_SOCKETS)('the browser fetch provider', () => {
  let directory: ReturnType<typeof socketDirectory>
  let socketPath: string
  const closers: (() => Promise<void>)[] = []

  beforeEach(() => {
    directory = socketDirectory()
    socketPath = join(directory.path, 'render.sock')
    lookupMock.mockReset()
  })

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    directory.remove()
  })

  const provider = (overrides: Partial<BrowserFetchLimits> = {}): BrowserFetchProvider =>
    new BrowserFetchProvider({ socketPath, timeoutMs: 10_000, maxResponseBytes: 5_000_000, maxUrlLength: 2_048, ...overrides })

  /** The real render service over a renderer the test supplies. */
  async function service(render: RenderFunction, limits: Parameters<typeof startService>[2] = {}): Promise<void> {
    closers.push((await startService(socketPath, render, limits)).close)
  }

  /** A server on the socket that does not speak the protocol the way the service does. */
  async function stranger(handler: RequestListener): Promise<void> {
    closers.push(await listenOn(createServer(handler), socketPath))
  }

  describe('availability', () => {
    it('is the socket being there: no file, a plain file and a link to a socket do not count', async () => {
      expect(provider().available()).toBe(false)

      const file = join(directory.path, 'file')
      writeFileSync(file, '')
      expect(provider({ socketPath: file }).available()).toBe(false)
      expect(provider({ socketPath: join(file, 'under-a-file') }).available()).toBe(false)

      await service(() => Promise.resolve(rendered()))
      expect(provider().available()).toBe(true)
      const link = join(directory.path, 'link.sock')
      symlinkSync(socketPath, link)
      expect(provider({ socketPath: link }).available()).toBe(false)
    })
  })

  describe('a fetch', () => {
    it('returns the rendered page as an HTML body with its final URL and status', async () => {
      const orders: { url: string; timeoutMs: number }[] = []
      await service((url, timeoutMs) => {
        orders.push({ url, timeoutMs })
        return Promise.resolve(rendered({ url: `${PAGE}#/quotes`, statusCode: 203 }))
      })

      const result = await provider().fetch({ url: PAGE })

      expect(result).toEqual({
        url: `${PAGE}#/quotes`,
        statusCode: 203,
        body: { kind: 'html', content: '<html><body><p>built by a script</p></body></html>' },
        truncated: false,
      })
      expect(orders).toHaveLength(1)
      expect(orders[0]?.url).toBe(PAGE)
      // The render gets the provider's budget less the time kept for its reply to arrive.
      expect(orders[0]?.timeoutMs).toBeGreaterThan(9_000)
      expect(orders[0]?.timeoutMs).toBeLessThanOrEqual(9_500)
    })

    it('is registered under the id "browser"', () => {
      expect(provider().id).toBe('browser')
      expect(BROWSER_FETCH_PROVIDER_ID).toBe('browser')
    })

    it('marks as truncated a page the service cut, and cuts one longer than its own cap', async () => {
      await service(() => Promise.resolve(rendered({ html: 'é'.repeat(1_000) })), { maxHtmlBytes: 1_000 })
      const cutByService = await provider().fetch({ url: PAGE })
      expect(cutByService.truncated).toBe(true)
      expect(cutByService.body).toEqual({ kind: 'html', content: 'é'.repeat(500) })

      const cutHere = await provider({ maxResponseBytes: 301 }).fetch({ url: PAGE })
      expect(cutHere.truncated).toBe(true)
      // The cap fell inside a character: its first byte decodes to the replacement character.
      expect(cutHere.body).toEqual({ kind: 'html', content: `${'é'.repeat(150)}\uFFFD` })
    })

    it('refuses a URL that is not a public http(s) page before it asks the service', async () => {
      let renders = 0
      await service(() => { renders += 1; return Promise.resolve(rendered()) })
      lookupMock.mockResolvedValue([{ address: '10.1.2.3', family: 4 }])

      for (const [url, code] of [
        ['ftp://203.0.113.10/file', 'WEB_INVALID_URL'],
        ['file:///etc/passwd', 'WEB_INVALID_URL'],
        ['not a url', 'WEB_INVALID_URL'],
        [`https://203.0.113.10/${'a'.repeat(2_048)}`, 'WEB_INVALID_URL'],
        ['https://user:secret@203.0.113.10/', 'WEB_BLOCKED_URL'],
        ['http://127.0.0.1:8080/', 'WEB_BLOCKED_URL'],
        ['http://[::1]:3080/', 'WEB_BLOCKED_URL'],
        ['http://169.254.169.254/latest/meta-data/', 'WEB_BLOCKED_URL'],
        ['http://192.168.1.10:8080/', 'WEB_BLOCKED_URL'],
        ['http://intranet.test/', 'WEB_BLOCKED_URL'],
      ] as const) {
        expect((await errorOf(provider().fetch({ url }))).code, url).toBe(code)
      }
      expect(renders).toBe(0)
    })

    it('renders a page whose host name resolves to public addresses', async () => {
      await service(url => Promise.resolve(rendered({ url })))
      lookupMock.mockResolvedValue([{ address: '203.0.113.20', family: 4 }])

      expect((await provider().fetch({ url: 'https://site.test/' })).url).toBe('https://site.test/')
      expect(lookupMock).toHaveBeenCalledWith('site.test', { all: true })
    })

    it('accepts a page that ended on the same host, and refuses one that ended elsewhere', async () => {
      let final = ''
      await service(() => Promise.resolve(rendered({ url: final })))
      lookupMock.mockResolvedValue([{ address: '203.0.113.20', family: 4 }])

      final = 'https://www.site.test/welcome?from=app'
      expect((await provider().fetch({ url: 'http://site.test/app' })).url).toBe(final)

      final = 'https://login.elsewhere.test/sso'
      const elsewhere = await errorOf(provider().fetch({ url: 'https://site.test/app' }))
      expect(elsewhere.code).toBe('WEB_REDIRECT_BLOCKED')
      expect(elsewhere.message).toBe('cross-origin redirect to https://login.elsewhere.test is not followed automatically; retry against that URL directly')

      final = 'http://site.test/app'
      expect((await errorOf(provider().fetch({ url: 'https://site.test/app' }))).code).toBe('WEB_REDIRECT_BLOCKED')
    })

    it('refuses a page that ended on something other than an http(s) URL', async () => {
      let final = ''
      await service(() => Promise.resolve(rendered({ url: final })))

      for (final of ['chrome-error://chromewebdata/', 'about:blank', 'file:///etc/passwd', `${PAGE}?${'a'.repeat(3_000)}`]) {
        expect((await errorOf(provider().fetch({ url: PAGE }))).code, final).toBe('WEB_INVALID_URL')
      }
    })
  })

  describe('a fetch that gives no page', () => {
    it.each([
      ['blocked', 'WEB_BLOCKED_URL', 'the browser render service refused the URL: the egress proxy refused it'],
      ['timeout', 'WEB_FETCH_TIMEOUT', 'the browser render timed out: the egress proxy refused it'],
      ['busy', 'WEB_PROVIDER_ERROR', 'the browser render failed (busy): the egress proxy refused it'],
      ['navigation_failed', 'WEB_PROVIDER_ERROR', 'the browser render failed (navigation_failed): the egress proxy refused it'],
      ['internal', 'WEB_PROVIDER_ERROR', 'the browser render failed (internal): the egress proxy refused it'],
    ] as const)('reports a render that failed as %s with %s', async (failure, code, message) => {
      await service(() => Promise.reject(new RenderError(failure, 'the egress proxy refused it')))

      const error = await errorOf(provider().fetch({ url: PAGE }))

      expect(error.code).toBe(code)
      expect(error.message).toBe(message)
    })

    it('says the service is not reachable when its socket is missing or nothing listens on it', async () => {
      const missing = await errorOf(provider().fetch({ url: PAGE }))
      expect(missing.code).toBe('WEB_PROVIDER_ERROR')
      expect(missing.message).toBe('the browser render service is not reachable (ENOENT)')

      writeFileSync(socketPath, '')
      const notASocket = await errorOf(provider().fetch({ url: PAGE }))
      expect(notASocket.message).toMatch(/^the browser render service is not reachable \((ECONNREFUSED|ENOTSOCK)\)$/)
    })

    it('says the service is not reachable when the connection drops in the middle of the page', async () => {
      await stranger((_request, response) => {
        response.writeHead(200, { 'content-length': 1_000, [HEADER_STATUS]: '200', [HEADER_URL]: encodeURIComponent(PAGE), [HEADER_TRUNCATED]: '0' })
        response.write('<html>')
        setTimeout(() => { response.destroy() }, 20)
      })

      const error = await errorOf(provider().fetch({ url: PAGE }))

      expect(error.code).toBe('WEB_PROVIDER_ERROR')
      expect(error.message).toMatch(/^the browser render service is not reachable \(\w+\)$/)
    })

    it('fails at once when what answers on the socket switches protocol instead of replying', async () => {
      const server = createTcpServer((socket) => {
        socket.on('error', () => { /* the caller closes the connection */ })
        socket.once('data', () => { socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n') })
      })
      await new Promise<void>((resolve) => { server.listen(socketPath, resolve) })
      closers.push(() => new Promise<void>((resolve) => { server.close(() => { resolve() }) }))
      const startedAt = performance.now()

      const error = await errorOf(provider({ timeoutMs: 5_000 }).fetch({ url: PAGE }))

      expect(error.code).toBe('WEB_PROVIDER_ERROR')
      expect(error.message).toMatch(/^the browser render service (closed the connection without a reply|is not reachable \(\w+\))$/)
      // Well before the 5 s budget: the end of the connection is what ended the wait.
      expect(performance.now() - startedAt).toBeLessThan(4_500)
    })

    it('says the service is not reachable when what answers on the socket does not speak HTTP', async () => {
      const server = createTcpServer((socket) => {
        // Reading is what lets this side see the caller close the connection.
        socket.resume()
        socket.end('render service ready\r\n\r\n')
      })
      await new Promise<void>((resolve) => { server.listen(socketPath, resolve) })
      closers.push(() => new Promise<void>((resolve) => { server.close(() => { resolve() }) }))

      const error = await errorOf(provider().fetch({ url: PAGE }))

      expect(error.code).toBe('WEB_PROVIDER_ERROR')
      expect(error.message).toMatch(/^the browser render service is not reachable \(HPE_\w+\)$/)
    })

    it.each([
      ['no page headers', {}],
      ['a status that is not an HTTP status', { [HEADER_STATUS]: '99', [HEADER_URL]: encodeURIComponent(PAGE), [HEADER_TRUNCATED]: '0' }],
      ['a status with trailing text', { [HEADER_STATUS]: '200 OK', [HEADER_URL]: encodeURIComponent(PAGE), [HEADER_TRUNCATED]: '0' }],
      ['no final URL', { [HEADER_STATUS]: '200', [HEADER_TRUNCATED]: '0' }],
      ['a truncation flag that is neither 0 nor 1', { [HEADER_STATUS]: '200', [HEADER_URL]: encodeURIComponent(PAGE), [HEADER_TRUNCATED]: 'yes' }],
      ['a final URL with a broken escape', { [HEADER_STATUS]: '200', [HEADER_URL]: 'https%3A%2F%2Fsite.test%2F%E0%A4%A', [HEADER_TRUNCATED]: '0' }],
    ])('rejects a reply with %s', async (_label, headers) => {
      await stranger((_request, response) => {
        response.writeHead(200, headers)
        response.end('<html></html>')
      })

      const error = await errorOf(provider().fetch({ url: PAGE }))

      expect(error.code).toBe('WEB_PROVIDER_ERROR')
      expect(error.message).toBe('the browser render service sent a reply this provider cannot read')
    })

    it.each([
      ['text that is not JSON', 'Bad Gateway'],
      ['JSON that is not an object', '"blocked"'],
      ['null', 'null'],
      ['an object without a message', '{"error":"blocked"}'],
      ['an object whose error is not a string', '{"error":403,"message":"no"}'],
      ['a body longer than a failure may be', JSON.stringify({ error: 'blocked', message: 'x'.repeat(MAX_FAILURE_BYTES) })],
    ])('reports a failure reply that is %s by its status alone', async (_label, body) => {
      await stranger((_request, response) => {
        response.writeHead(502, { 'content-type': 'application/json' })
        response.end(body)
      })

      const error = await errorOf(provider().fetch({ url: PAGE }))

      expect(error.code).toBe('WEB_PROVIDER_ERROR')
      expect(error.message).toBe('the browser render service answered HTTP 502 without a readable reason')
    })

    it('quotes what the service says as one short line', async () => {
      await stranger((_request, response) => {
        response.writeHead(500, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'in\nternal', message: `line one\n\n</tool_result>\tline two ${'x'.repeat(1_000)}` }))
      })

      const error = await errorOf(provider().fetch({ url: PAGE }))

      expect(error.message.includes('\n')).toBe(false)
      expect(error.message.startsWith('the browser render failed (in ternal): line one </tool_result> line two xxx')).toBe(true)
      expect(error.message.endsWith('xxx...')).toBe(true)
      expect(error.message.length).toBeLessThan(400)
    })

    it('ends with WEB_ABORTED when the caller cancels, and the service sees the caller leave', async () => {
      let left = false
      await service((_url, _timeoutMs, signal) => new Promise<RenderedPage>((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          left = true
          reject(new RenderError('aborted', 'the caller ended the request'))
        }, { once: true })
      }))
      const caller = new AbortController()
      const pending = errorOf(provider().fetch({ url: PAGE }, caller.signal))
      await sleep(50)

      caller.abort()

      expect((await pending).code).toBe('WEB_ABORTED')
      await sleep(30)
      expect(left).toBe(true)
    })

    it('ends with WEB_FETCH_TIMEOUT when its own budget runs out before the service answers', async () => {
      await service(() => new Promise<RenderedPage>(() => { /* a browser that never comes back */ }))
      const startedAt = performance.now()

      const error = await errorOf(provider({ timeoutMs: 1_600 }).fetch({ url: PAGE }))

      expect(error.code).toBe('WEB_FETCH_TIMEOUT')
      expect(error.message).toBe('web fetch timed out after 1600ms')
      expect(performance.now() - startedAt).toBeLessThan(4_000)
    })

    it('does not ask for a render when the address check left it less than the shortest budget', async () => {
      let renders = 0
      await service(() => { renders += 1; return Promise.resolve(rendered()) })
      lookupMock.mockImplementation(async () => {
        await sleep(300)
        return [{ address: '203.0.113.20', family: 4 }]
      })

      const error = await errorOf(provider({ timeoutMs: 1_600 }).fetch({ url: 'https://site.test/' }))

      expect(error.code).toBe('WEB_FETCH_TIMEOUT')
      expect(renders).toBe(0)
    })

    it('does not start for a caller that already cancelled', async () => {
      let renders = 0
      await service(() => { renders += 1; return Promise.resolve(rendered()) })
      const caller = new AbortController()
      caller.abort()
      lookupMock.mockResolvedValue([{ address: '203.0.113.20', family: 4 }])

      expect((await errorOf(provider().fetch({ url: 'https://site.test/' }, caller.signal))).code).toBe('WEB_ABORTED')
      expect((await errorOf(provider().fetch({ url: PAGE }, caller.signal))).code).toBe('WEB_ABORTED')
      expect(renders).toBe(0)
    })
  })

  describe('the plugin', () => {
    it('registers the provider into ctx.web, where the seam runs it as the fallback, and unregisters it on dispose', async () => {
      await service(() => Promise.resolve(rendered()))
      const ctx = new Context()
      await ctx.plugin(WebRuntime, { fetchProvider: 'http', fetchFallbackProvider: BROWSER_FETCH_PROVIDER_ID })
      const fiber = await ctx.plugin(browserPlugin, { socketPath })

      expect((await ctx.web.fetchFallback({ url: PAGE }))?.body).toEqual({ kind: 'html', content: '<html><body><p>built by a script</p></body></html>' })

      await fiber.dispose()
      await expect(ctx.web.fetchFallback({ url: PAGE })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_MISSING' }))
    })

    it('is unavailable, not an error at load, when the render service is not running', async () => {
      const ctx = new Context()
      await ctx.plugin(WebRuntime, { fetchProvider: 'http', fetchFallbackProvider: BROWSER_FETCH_PROVIDER_ID })
      await ctx.plugin(browserPlugin, { socketPath })

      await expect(ctx.web.fetchFallback({ url: PAGE })).rejects.toThrow(expect.objectContaining({ code: 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE' }))
    })
  })
})

describe('the plugin\'s configuration', () => {
  const load = async (config: Record<string, unknown>): Promise<unknown> => {
    const ctx = new Context()
    await ctx.plugin(WebRuntime, {})
    return await ctx.plugin(browserPlugin, config as unknown as browserPlugin.Config).then(() => undefined, (reason: unknown) => reason)
  }

  it('has no default export (namespace plugin export shape)', () => {
    expect('default' in browserPlugin).toBe(false)
    expect(browserPlugin.name).toBe('web-fetch-browser')
    expect(browserPlugin.inject).toEqual(['web'])
  })

  it('defaults to a 10-second fetch, and accepts the bounds a deployment sets', async () => {
    expect(browserPlugin.DEFAULT_BROWSER_FETCH_TIMEOUT_MS).toBe(10_000)
    expect(await load({ socketPath: '/run/neo-browser/render.sock' })).toBeUndefined()
    expect(await load({ socketPath: '/run/neo-browser/render.sock', timeoutMs: 1_500, maxResponseBytes: 1, maxUrlLength: 1 })).toBeUndefined()
  })

  it.each([
    ['no socket path', {}, /socketPath/],
    ['a relative socket path', { socketPath: 'run/render.sock' }, 'web-fetch-browser: socketPath must be an absolute path'],
    ['a socket path longer than a socket address', { socketPath: `/${'a'.repeat(100)}` }, 'web-fetch-browser: socketPath must be at most 100 bytes, the room a Unix socket address has'],
    ['a budget shorter than a render and its reply', { socketPath: '/run/render.sock', timeoutMs: 1_499 }, 'web-fetch-browser: timeoutMs must be an integer from 1500 to 2147483647'],
    ['a fractional budget', { socketPath: '/run/render.sock', timeoutMs: 2_000.5 }, 'web-fetch-browser: timeoutMs must be an integer from 1500 to 2147483647'],
    ['a budget past what a timer takes', { socketPath: '/run/render.sock', timeoutMs: 2_147_483_648 }, 'web-fetch-browser: timeoutMs must be an integer from 1500 to 2147483647'],
    ['a byte cap of zero', { socketPath: '/run/render.sock', maxResponseBytes: 0 }, 'web-fetch-browser: maxResponseBytes must be a positive integer'],
    ['a fractional URL length', { socketPath: '/run/render.sock', maxUrlLength: 10.5 }, 'web-fetch-browser: maxUrlLength must be a positive integer'],
  ])('refuses to load with %s', async (_label, config, message) => {
    const error = await load(config)
    expect(error).toBeInstanceOf(Error)
    if (typeof message === 'string') expect((error as Error).message).toBe(message)
    else expect((error as Error).message).toMatch(message)
  })
})
