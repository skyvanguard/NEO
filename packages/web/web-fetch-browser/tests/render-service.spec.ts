import { connect as netConnect } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HEADER_STATUS, HEADER_TRUNCATED, HEADER_URL, MAX_FINAL_URL_CHARS, MAX_REQUEST_BYTES } from '../src/render-protocol.ts'
import { RenderSlots, capUtf8, faultKind, parseRenderRequest } from '../src/render-service.ts'
import { RenderError } from '../src/renderer.ts'
import type { RenderedPage } from '../src/renderer.ts'
import { HAS_UNIX_SOCKETS, deferred, exchange, socketDirectory, startService, until } from './support.ts'
import type { RenderFunction, Reply } from './support.ts'

const page = (overrides: Partial<RenderedPage> = {}): RenderedPage => ({ url: 'https://site.test/final', statusCode: 200, html: '<html><body>rendered</body></html>', ...overrides })
const order = (url: string, timeoutMs: unknown = 10_000): string => JSON.stringify({ url, timeoutMs })
const failure = (reply: Reply): unknown => JSON.parse(reply.body.toString('utf8'))

describe('cutting HTML to a byte cap', () => {
  it('keeps a text that fits whole', () => {
    expect(capUtf8('abc', 3)).toEqual({ bytes: Buffer.from('abc'), truncated: false })
    expect(capUtf8('', 1)).toEqual({ bytes: Buffer.alloc(0), truncated: false })
  })

  it('cuts at the cap, and before a character the cap would split', () => {
    expect(capUtf8('abcdef', 4)).toEqual({ bytes: Buffer.from('abcd'), truncated: true })
    // "é" is two bytes and "€" three: a cut inside either steps back to its first byte.
    expect(capUtf8('aé', 2).bytes.toString('utf8')).toBe('a')
    expect(capUtf8('a€b', 3).bytes.toString('utf8')).toBe('a')
    expect(capUtf8('a€b', 4).bytes.toString('utf8')).toBe('a€')
    expect(capUtf8('€', 1)).toEqual({ bytes: Buffer.alloc(0), truncated: true })
    expect(capUtf8('😀😀', 5).bytes.toString('utf8')).toBe('😀')
  })
})

describe('the kind of a fault', () => {
  it('is the name of what was thrown and its code, whatever was thrown', () => {
    expect(faultKind(new TypeError('cannot read https://secret.test/'))).toBe('TypeError')
    expect(faultKind(Object.assign(new Error('open /tmp/x'), { code: 'EACCES' }))).toBe('Error EACCES')
    expect(faultKind(null)).toBe('undefined')
    expect(faultKind(undefined)).toBe('undefined')
    expect(faultKind('a string')).toBe('undefined')
  })
})

describe('a render request', () => {
  const parse = (body: string, maxRenderMs = 60_000) => parseRenderRequest(Buffer.from(body), maxRenderMs)
  const refused = (body: string): unknown => {
    try {
      parse(body)
    } catch (error: unknown) {
      return error
    }
    return undefined
  }

  it('is a URL and a budget; the URL comes back as the parser writes it and the budget whole and capped', () => {
    expect(parse(order('https://Site.Test/a b?q=1'))).toEqual({ url: 'https://site.test/a%20b?q=1', timeoutMs: 10_000 })
    expect(parse(order('http://203.0.113.10:8080/'), 5_000)).toEqual({ url: 'http://203.0.113.10:8080/', timeoutMs: 5_000 })
    expect(parse(order('https://site.test/', 1234.9)).timeoutMs).toBe(1_234)
  })

  it.each([
    ['text that is not JSON', 'render https://site.test/'],
    ['an empty body', ''],
    ['null', 'null'],
    ['a number', '5'],
    ['an array', '["https://site.test/", 1000]'],
    ['an object without a url', '{"timeoutMs":1000}'],
    ['a url that is not a string', '{"url":5,"timeoutMs":1000}'],
    ['a budget that is not a number', '{"url":"https://site.test/","timeoutMs":"1000"}'],
    ['no budget', '{"url":"https://site.test/"}'],
    ['a budget of zero', '{"url":"https://site.test/","timeoutMs":0}'],
    ['a negative budget', '{"url":"https://site.test/","timeoutMs":-5}'],
    ['an infinite budget', '{"url":"https://site.test/","timeoutMs":1e999}'],
    ['a url that does not parse', '{"url":"not a url","timeoutMs":1000}'],
  ])('is invalid as %s', (_label, body) => {
    expect(refused(body)).toMatchObject({ name: 'RenderError', code: 'invalid_request' })
  })

  it.each([
    'file:///etc/passwd', 'ftp://site.test/file', 'javascript:alert(1)', 'data:text/html,<p>x</p>', 'chrome://version/', 'about:blank',
    'view-source:https://site.test/', 'ws://site.test/', 'https://user:secret@site.test/', 'http://user@site.test/',
    'http://127.0.0.1/', 'http://127.0.0.1:8080/', 'http://127.1/', 'http://0x7f.0.0.1/', 'http://2130706433/',
    'http://[::1]:3080/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest/meta-data/', 'http://192.168.1.10:8080/',
    'http://10.0.0.1/', 'http://172.16.0.1/', 'http://100.100.100.100:8080/', 'http://[fd7a:115c:a1e0::1]/', 'http://[fe80::1]/',
  ])('is blocked for %s', (url) => {
    expect(refused(order(url))).toMatchObject({ name: 'RenderError', code: 'blocked' })
  })
})

describe('render slots', () => {
  const idle = new AbortController().signal

  it('are taken up to the limit and given back to the pool when nobody waits', async () => {
    const slots = new RenderSlots(2, 1)
    await slots.take(1_000, idle)
    await slots.take(1_000, idle)
    expect(slots.load).toEqual({ active: 2, waiting: 0 })
    slots.release()
    slots.release()
    expect(slots.load).toEqual({ active: 0, waiting: 0 })
  })

  it('pass from the render that ends to the first one in line', async () => {
    const slots = new RenderSlots(1, 2)
    await slots.take(1_000, idle)
    const entered: string[] = []
    const second = slots.take(1_000, idle).then(() => { entered.push('second') })
    const third = slots.take(1_000, idle).then(() => { entered.push('third') })
    expect(slots.load).toEqual({ active: 1, waiting: 2 })

    slots.release()
    await second
    expect(entered).toEqual(['second'])
    expect(slots.load).toEqual({ active: 1, waiting: 1 })
    slots.release()
    await third
    slots.release()
    expect(slots.load).toEqual({ active: 0, waiting: 0 })
  })

  it('refuse at once when the line is full, and after the wait when no slot comes free', async () => {
    const slots = new RenderSlots(1, 1)
    await slots.take(1_000, idle)
    const waiting = slots.take(40, idle).then(() => undefined, (error: unknown) => error)

    await expect(slots.take(1_000, idle)).rejects.toMatchObject({ code: 'busy', message: 'every render slot is in use and the waiting line is full' })
    expect(await waiting).toMatchObject({ code: 'busy', message: 'no render slot came free in time' })
    expect(slots.load).toEqual({ active: 1, waiting: 0 })
  })

  it('give nothing to a caller that had left before it asked', async () => {
    const slots = new RenderSlots(1, 1)

    await expect(slots.take(1_000, AbortSignal.abort())).rejects.toMatchObject({ code: 'aborted', message: 'the caller ended the request before its render started' })

    expect(slots.load).toEqual({ active: 0, waiting: 0 })
  })

  it('let a caller that leaves give up its place in line', async () => {
    const slots = new RenderSlots(1, 2)
    await slots.take(1_000, idle)
    const caller = new AbortController()
    const leaving = slots.take(1_000, caller.signal).then(() => undefined, (error: unknown) => error)
    const staying = slots.take(1_000, idle)

    caller.abort()

    expect(await leaving).toMatchObject({ code: 'aborted' })
    expect(slots.load).toEqual({ active: 1, waiting: 1 })
    slots.release()
    await staying
    expect(slots.load).toEqual({ active: 1, waiting: 0 })
  })
})

describe.skipIf(!HAS_UNIX_SOCKETS)('the render service', () => {
  let directory: ReturnType<typeof socketDirectory>
  let socketPath: string
  const closers: (() => Promise<void>)[] = []

  beforeEach(() => {
    directory = socketDirectory()
    socketPath = join(directory.path, 'render.sock')
  })

  afterEach(async () => {
    for (const close of closers.splice(0)) await close()
    directory.remove()
  })

  type Started = Awaited<ReturnType<typeof startService>>

  async function service(render: RenderFunction, limits: Parameters<typeof startService>[2] = {}): Promise<Started> {
    const started = await startService(socketPath, render, limits)
    closers.push(started.close)
    return started
  }

  it('renders the URL it is sent and answers with the HTML, the final URL and the status', async () => {
    const calls: { url: string; timeoutMs: number }[] = []
    const { events } = await service((url, timeoutMs) => {
      calls.push({ url, timeoutMs })
      return Promise.resolve(page({ url: 'https://site.test/app#/déjà vu', statusCode: 203, html: '<p>héllo</p>' }))
    })

    const reply = await exchange(socketPath, 'POST', '/render', order('https://site.test/app', 90_000))

    expect(reply.status).toBe(200)
    expect(reply.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(reply.headers[HEADER_STATUS]).toBe('203')
    expect(decodeURIComponent(reply.headers[HEADER_URL] as string)).toBe('https://site.test/app#/déjà vu')
    expect(reply.headers[HEADER_TRUNCATED]).toBe('0')
    expect(reply.body.toString('utf8')).toBe('<p>héllo</p>')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('https://site.test/app')
    // The budget asked for is capped at the service's own, less the little time already spent.
    expect(calls[0]?.timeoutMs).toBeGreaterThan(59_000)
    expect(calls[0]?.timeoutMs).toBeLessThanOrEqual(60_000)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'rendered', statusCode: 203, bytes: 13, truncated: false })
  })

  it('cuts HTML longer than its cap and says so', async () => {
    const { events } = await service(() => Promise.resolve(page({ html: 'é'.repeat(100) })), { maxHtmlBytes: 51 })

    const reply = await exchange(socketPath, 'POST', '/render', order('https://site.test/'))

    expect(reply.headers[HEADER_TRUNCATED]).toBe('1')
    expect(reply.body.toString('utf8')).toBe('é'.repeat(25))
    expect(events[0]).toMatchObject({ kind: 'rendered', bytes: 50, truncated: true })
  })

  it.each([
    ['blocked', 403], ['busy', 503], ['timeout', 504], ['navigation_failed', 502], ['aborted', 499], ['invalid_request', 400], ['internal', 500],
  ] as const)('answers a render that failed as %s with HTTP %i and the reason', async (code, status) => {
    const { events } = await service(() => Promise.reject(new RenderError(code, `why it is ${code}`)))

    const reply = await exchange(socketPath, 'POST', '/render', order('https://site.test/'))

    expect(reply.status).toBe(status)
    expect(reply.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(failure(reply)).toEqual({ error: code, message: `why it is ${code}` })
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ kind: 'failed', error: code })
    expect('fault' in (events[0] as object)).toBe(code === 'internal')
  })

  it('keeps the detail of its own fault out of the answer', async () => {
    const coded = Object.assign(new Error('EACCES: permission denied, open /tmp/profile for https://secret.test/'), { code: 'EACCES' })
    let fault = new Error('browserType.launch: failed at /ms-playwright/chromium for https://secret.test/')
    const { events } = await service(() => {
      const thrown = fault
      fault = coded
      return Promise.reject(thrown)
    })

    const reply = await exchange(socketPath, 'POST', '/render', order('https://secret.test/'))
    await exchange(socketPath, 'POST', '/render', order('https://secret.test/'))

    expect(reply.status).toBe(500)
    expect(failure(reply)).toEqual({ error: 'internal', message: 'the render service failed' })
    // The log gets the kind of the fault, and nothing of its message.
    expect(events.map(event => event.kind === 'failed' ? event.fault : undefined)).toEqual(['Error', 'Error EACCES'])
    expect(JSON.stringify(events)).not.toContain('secret')
  })

  it('refuses a request it will not render without starting a render', async () => {
    let renders = 0
    await service(() => { renders += 1; return Promise.resolve(page()) })

    const invalid = await exchange(socketPath, 'POST', '/render', 'not json')
    const blocked = await exchange(socketPath, 'POST', '/render', order('http://127.0.0.1:8080/'))
    const large = await exchange(socketPath, 'POST', '/render', order(`https://site.test/${'a'.repeat(MAX_REQUEST_BYTES)}`))

    expect([invalid.status, blocked.status, large.status]).toEqual([400, 403, 400])
    expect(failure(invalid)).toMatchObject({ error: 'invalid_request' })
    expect(failure(blocked)).toEqual({ error: 'blocked', message: 'the URL names a private or reserved address' })
    expect(failure(large)).toEqual({ error: 'invalid_request', message: 'the request body is too large' })
    expect(renders).toBe(0)
  })

  it('fails a page that ended on a URL too long to report', async () => {
    // Shorter than the cap as written, longer once percent-encoded for the reply header.
    await service(() => Promise.resolve(page({ url: `https://site.test/?${'&'.repeat(MAX_FINAL_URL_CHARS / 3)}` })))

    const reply = await exchange(socketPath, 'POST', '/render', order('https://site.test/'))

    expect(reply.status).toBe(502)
    expect(failure(reply)).toEqual({ error: 'navigation_failed', message: 'the page ended on a URL too long to report' })
  })

  it('reports its load, and knows no other endpoint', async () => {
    await service(() => Promise.resolve(page()))

    const health = await exchange(socketPath, 'GET', '/health')
    expect(health.status).toBe(200)
    expect(failure(health)).toEqual({ ok: true, active: 0, waiting: 0 })
    for (const [method, path] of [['GET', '/render'], ['POST', '/health'], ['GET', '/'], ['POST', '/render?x=1'], ['DELETE', '/render']] as const) {
      const reply = await exchange(socketPath, method, path)
      expect(reply.status, `${method} ${path}`).toBe(404)
      expect(failure(reply)).toMatchObject({ error: 'invalid_request' })
    }
  })

  it('runs no more renders at once than its limit, makes the next ones wait, and refuses the ones the line cannot hold', async () => {
    const gates = [deferred<RenderedPage>(), deferred<RenderedPage>()]
    const budgets: number[] = []
    let started = 0
    await service((_url, timeoutMs) => {
      budgets.push(timeoutMs)
      return (gates[started++] as (typeof gates)[number]).promise
    }, { maxConcurrent: 1, maxWaiting: 1 })

    const first = exchange(socketPath, 'POST', '/render', order('https://a.test/'))
    await until(() => started === 1)
    const second = exchange(socketPath, 'POST', '/render', order('https://b.test/', 5_000))
    while ((failure(await exchange(socketPath, 'GET', '/health')) as { waiting: number }).waiting === 0) await sleep(5)
    const third = await exchange(socketPath, 'POST', '/render', order('https://c.test/'))

    expect(third.status).toBe(503)
    expect(failure(third)).toEqual({ error: 'busy', message: 'every render slot is in use and the waiting line is full' })
    expect(failure(await exchange(socketPath, 'GET', '/health'))).toEqual({ ok: true, active: 1, waiting: 1 })
    expect(started).toBe(1)

    await sleep(60)
    gates[0]?.resolve(page({ html: 'first' }))
    expect((await first).body.toString('utf8')).toBe('first')
    await until(() => started === 2)
    gates[1]?.resolve(page({ html: 'second' }))
    expect((await second).body.toString('utf8')).toBe('second')
    // The time the second render waited in line came out of its budget.
    expect(budgets[1]).toBeLessThanOrEqual(5_000 - 60)
    expect(budgets[1]).toBeGreaterThan(3_000)
    expect(failure(await exchange(socketPath, 'GET', '/health'))).toEqual({ ok: true, active: 0, waiting: 0 })
  })

  it('answers busy to a render that waited its whole budget for a slot', async () => {
    const gate = deferred<RenderedPage>()
    let started = 0
    const { events } = await service(() => { started += 1; return gate.promise }, { maxConcurrent: 1, maxWaiting: 2 })
    const first = exchange(socketPath, 'POST', '/render', order('https://a.test/'))
    await until(() => started === 1)

    const waited = await exchange(socketPath, 'POST', '/render', order('https://b.test/', 50))

    expect(waited.status).toBe(503)
    expect(failure(waited)).toEqual({ error: 'busy', message: 'no render slot came free in time' })
    expect(started).toBe(1)
    gate.resolve(page())
    await first
    expect(events.map(event => event.kind)).toEqual(['failed', 'rendered'])
  })

  it('ends the render of a caller that hung up', async () => {
    let signalSeen: AbortSignal | undefined
    const { events } = await service((_url, _timeoutMs, signal) => {
      signalSeen = signal
      return new Promise<RenderedPage>((_resolve, reject) => {
        signal.addEventListener('abort', () => { reject(new RenderError('aborted', 'the caller ended the request')) }, { once: true })
      })
    })
    const socket = netConnect(socketPath)
    const body = order('https://slow.test/')
    socket.write(`POST /render HTTP/1.1\r\nHost: render\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`)
    await until(() => signalSeen !== undefined)
    expect(signalSeen?.aborted).toBe(false)

    socket.destroy()

    await until(() => events.length === 1)
    expect(signalSeen?.aborted).toBe(true)
    expect(events[0]).toMatchObject({ kind: 'failed', error: 'aborted' })
    expect(failure(await exchange(socketPath, 'GET', '/health'))).toEqual({ ok: true, active: 0, waiting: 0 })
  })

  it('counts a caller that hung up while sending its request as gone, not as a fault', async () => {
    let renders = 0
    const { events } = await service(() => { renders += 1; return Promise.resolve(page()) })
    const socket = netConnect(socketPath)
    socket.write('POST /render HTTP/1.1\r\nHost: render\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"url":"https://')
    await sleep(30)

    socket.destroy()

    await until(() => events.length === 1)
    expect(events[0]).toMatchObject({ kind: 'failed', error: 'aborted' })
    expect(renders).toBe(0)
  })
})
