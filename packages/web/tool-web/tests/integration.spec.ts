/**
 * Integration: the real fetch backend (`@neo/web-fetch-http`) + a real search provider
 * (`@neo/web-search-exa`) + the real seam (`@neo/web`) + the model tool (`@neo/tool-web`) + the
 * tool-call timeout policy (`@neo/tool-call-timeout-policy`), exercised through `ctx.tools.execute()` —
 * nothing bypasses the tool registry. Fetch verifies world effects against loopback HTTP; search
 * uses the real Exa provider with only its network boundary stubbed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import { Context } from '@neo/cordis'
import { CallId } from '@neo/llm'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@neo/tools'
import WebRuntime from '@neo/web'
import * as WebFetchLocal from '@neo/web-fetch-http'
import * as WebSearchExa from '@neo/web-search-exa'
import * as ToolWeb from '@neo/tool-web'
import * as TimeoutPolicy from '@neo/tool-call-timeout-policy'
import { buildPdf } from './pdf-fixture.ts'

const testToolSignal = new AbortController().signal

type Handler = (req: IncomingMessage, res: ServerResponse) => void

let server: Server
let base: string
let handler: Handler
let ctx: Context
let fiber: Awaited<ReturnType<Context['plugin']>>

beforeEach(async () => {
  handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<h1>Hello</h1><p>World</p>') }
  server = createServer((req, res) => { handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(WebRuntime, { searchProvider: WebSearchExa.EXA_PROVIDER_ID, fetchProvider: WebFetchLocal.LOCAL_FETCH_PROVIDER_ID })
  // The integration server is loopback (127.0.0.1), so opt out of the
  // private-address guard as the provider's own suite does.
  await ctx.plugin(WebFetchLocal, { allowPrivateAddresses: true })
  await ctx.plugin(WebSearchExa, { apiKey: 'exa-key', baseURL: 'https://api.exa.test' })
  // The shipped deployment shape: the tool-call budget is declared by tool-web
  // config (default 30s, attached as ToolDefinition.timeoutMs) and enforced by
  // the zero-config timeout-policy plugin, set above the provider backstop so the
  // policy normally wins.
  await ctx.plugin(TimeoutPolicy)
  fiber = await ctx.plugin(ToolWeb)
})

afterEach(async () => {
  await fiber.dispose()
  vi.unstubAllGlobals()
  await new Promise<void>(resolve => server.close(() => { resolve() }))
})

let counter = 0
function call(name: string, args: unknown): Promise<ToolExecutionResult> {
  return ctx.tools.execute({ signal: testToolSignal, callId: CallId(`call-${++counter}`), name, arguments: args })
}

/** Call web_fetch and return its canonical value, which the registry carries as opaque JSON. */
async function fetchValue(args: Record<string, unknown>): Promise<ToolWeb.WebFetchOutput> {
  return (await call('web_fetch', args)).value as unknown as ToolWeb.WebFetchOutput
}

describe('web_fetch integration over the real backend', () => {
  it('fetches an html page and renders it to markdown', async () => {
    const out = await call('web_fetch', { url: base })
    expect(out.isError).toBe(false)
    const text = out.content.map(b => b.type === 'text' ? b.text : '').join('')
    expect(text).toContain(`Fetched ${base}`)
    expect(text).toContain('# Hello')
    expect(text).toContain('World')
  })

  it('reads a page far longer than one part to its end, with the main content only', async () => {
    // About 450,000 characters of HTML. The text that matters is in the last paragraph, which the
    // provider's old 100,000-character cut never delivered.
    const paragraphs = Array.from({ length: 4_000 }, (_, index) => `<p>Paragraph ${index} of the long article, with enough words in it to read like prose and not like a list.</p>`).join('')
    const page = `<html><head><title>A long article</title></head><body><nav>${'<a href="/x">menu entry</a> '.repeat(200)}</nav><article><h1>A long article</h1>${paragraphs}<p>The last sentence names the needle: zanzibar.</p></article><footer>site footer text</footer></body></html>`
    expect(page.length).toBeGreaterThan(300_000)
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page) }

    const first = await fetchValue({ url: base })
    expect(first).toMatchObject({ kind: 'markdown', title: 'A long article', start: 0, truncated: false, next: 30_000 })
    expect(first.totalChars).toBeGreaterThan(150_000)
    expect(first.wordCount).toBeGreaterThan(30_000)

    let text = first.content
    let calls = 1
    for (let next = first.next; next !== undefined; calls += 1) {
      const part = await fetchValue({ url: base, start: next })
      text += part.content
      next = part.next
    }
    expect(text).toHaveLength(first.totalChars)
    expect(text).toContain('Paragraph 0 of the long article')
    expect(text).toContain('Paragraph 3999 of the long article')
    expect(text.trimEnd().endsWith('The last sentence names the needle: zanzibar.')).toBe(true)
    expect(text).not.toContain('menu entry')
    expect(text).not.toContain('site footer text')
    expect(calls).toBe(Math.ceil(first.totalChars / 30_000))
  })

  it('returns the same page as received with format raw, in parts of the size asked for', async () => {
    const page = `<html><body>${'<p>raw paragraph</p>'.repeat(9_000)}</body></html>`
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page) }
    const first = await fetchValue({ url: base, format: 'raw', max_chars: 100_000 })
    expect(first).toMatchObject({ kind: 'html', start: 0, totalChars: page.length, next: 100_000 })
    const second = await fetchValue({ url: base, format: 'raw', max_chars: 100_000, start: 100_000 })
    expect(first.content + second.content).toBe(page)
    expect(second.next).toBeUndefined()
  })

  it('fetches a PDF and returns its text under page markers', async () => {
    const file = buildPdf({ pages: [['Annual report', 'Revenue rose.'], ['Costs fell.']], title: 'Annual report' })
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': String(file.byteLength) }); res.end(file) }
    const out = await call('web_fetch', { url: `${base}/report.pdf` })
    expect(out.isError).toBe(false)
    const content = '[Page 1 of 2]\n\nAnnual report\nRevenue rose.\n\n[Page 2 of 2]\n\nCosts fell.'
    expect(out.value).toMatchObject({ url: `${base}/report.pdf`, statusCode: 200, kind: 'pdf', title: 'Annual report', pages: 2, content, truncated: false })
    expect(out.content.map(b => b.type === 'text' ? b.text : '').join(''))
      .toBe(`Fetched ${base}/report.pdf (HTTP 200)\nTitle: Annual report\nPages: 2\n\n${content}`)
  })

  it('says a scanned PDF has no text layer', async () => {
    const file = buildPdf({ pages: [[], []] })
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(file) }
    const out = await call('web_fetch', { url: `${base}/scan.pdf` })
    expect(out.isError).toBe(true)
    expect(out.error?.info?.code).toBe('WEB_PDF_NO_TEXT')
  })

  it.each(['markdown', 'raw'])('returns a JSON body unchanged with format %s', async (format) => {
    const body = JSON.stringify({ name: 'neo', tags: ['<b>not html</b>', 'a & b'], nested: { n: 1 } }, null, 2)
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(body) }
    const out = await call('web_fetch', { url: base, format })
    expect(out.value).toMatchObject({ kind: 'text', content: body, totalChars: body.length, statusCode: 200 })
    expect(out.content.map(b => b.type === 'text' ? b.text : '').join('')).toBe(`Fetched ${base}/ (HTTP 200)\n\n${body}`)
  })

  it('reports a 404 as a result, not an error', async () => {
    handler = (_req, res) => { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('missing') }
    const out = await call('web_fetch', { url: base })
    expect(out.isError).toBe(false)
    expect(out.content.map(b => b.type === 'text' ? b.text : '').join('')).toContain('HTTP 404')
  })

  it('surfaces WEB_INVALID_URL as a structured tool error', async () => {
    const out = await call('web_fetch', { url: 'ftp://example.com' })
    expect(out.isError).toBe(true)
    expect(out.error?.info?.code).toBe('WEB_INVALID_URL')
  })

  it('surfaces a blocked cross-origin redirect as WEB_REDIRECT_BLOCKED', async () => {
    handler = (_req, res) => { res.writeHead(302, { location: 'https://example.com/' }); res.end() }
    const out = await call('web_fetch', { url: base })
    expect(out.isError).toBe(true)
    expect(out.error?.info?.code).toBe('WEB_REDIRECT_BLOCKED')
  })
})

describe('web_search integration over the real Exa provider', () => {
  it('runs web_search end-to-end and formats the provider result', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ results: [{ url: 'https://result.test', title: 'Result', highlights: ['a highlight'] }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )))
    const out = await call('web_search', { query: 'neo-default-route' })
    expect(out.isError).toBe(false)
    expect(out.content.map(b => b.type === 'text' ? b.text : '').join('')).toContain('[Result](https://result.test)')
  })
})

describe('tool-call timeout policy over the migrated web tools', () => {
  it('neither model schema exposes a timeout parameter after the migration', () => {
    const byName = new Map(ctx.tools.schemas().map(s => [s.name, s]))
    const fetchParams = byName.get('web_fetch')!.parameters as { properties: Record<string, unknown> }
    const searchParams = byName.get('web_search')!.parameters as { properties: Record<string, unknown> }
    expect(Object.keys(fetchParams.properties)).toEqual(['url', 'start', 'max_chars', 'format'])
    expect('timeout_ms' in fetchParams.properties).toBe(false)
    expect(Object.keys(searchParams.properties)).toEqual(['query', 'page', 'time_range', 'language'])
  })
})

describe('tool-call timeout returns TOOL_TIMEOUT (deadline wins over a slow fetch)', () => {
  let slowServer: Server
  let slowBase: string
  let openSockets: ServerResponse[]
  let tctx: Context
  let tfiber: Awaited<ReturnType<Context['plugin']>>

  beforeEach(async () => {
    // A server that never responds: it holds the connection open until the
    // client aborts. The cooperative deadline (via exec.signal → the fetch
    // provider → undici) is what ends the call.
    openSockets = []
    slowServer = createServer((_req, res) => { openSockets.push(res) })
    await new Promise<void>(resolve => slowServer.listen(0, '127.0.0.1', resolve))
    slowBase = `http://127.0.0.1:${(slowServer.address() as AddressInfo).port}`

    tctx = new Context()
    await tctx.plugin(SystemPrompt)
    await tctx.plugin(ToolRuntime)
    await tctx.plugin(WebRuntime, { fetchProvider: WebFetchLocal.LOCAL_FETCH_PROVIDER_ID })
    // Provider backstop well ABOVE the tool-call budget, so the policy wins.
    // Loopback slow server, so opt out of the private-address guard too.
    await tctx.plugin(WebFetchLocal, { timeoutMs: 30_000, allowPrivateAddresses: true })
    await tctx.plugin(TimeoutPolicy)
    // The tool-call budget is declared by tool-web config, enforced by the policy.
    tfiber = await tctx.plugin(ToolWeb, { fetchTimeoutMs: 50 })
  })

  afterEach(async () => {
    for (const res of openSockets) res.destroy()
    await tfiber.dispose()
    await new Promise<void>(resolve => slowServer.close(() => { resolve() }))
  })

  it('returns a structured TOOL_TIMEOUT (not the provider WEB_FETCH_TIMEOUT) when the tool-call budget wins', async () => {
    const out = await tctx.tools.execute({ signal: testToolSignal, callId: CallId('slow-1'), name: 'web_fetch', arguments: { url: slowBase } })
    expect(out.isError).toBe(true)
    // The outer tool-call deadline won: TOOL_TIMEOUT, owned by @neo/tool-call-timeout-policy,
    // NOT the provider's own WEB_FETCH_TIMEOUT (its 30s backstop never fired).
    expect(out.error?.info?.code).toBe('TOOL_TIMEOUT')
    const text = out.content.map(b => (b.type === 'text' ? b.text : '')).join('')
    expect(text).toContain('timed out after 50ms')
  })

  it('the provider backstop still protects a direct provider call (no tool-call policy in that path)', async () => {
    // A direct provider caller bypasses tools/execute, so a short configured backstop
    // must produce provider-owned WEB_FETCH_TIMEOUT rather than TOOL_TIMEOUT.
    const direct = new WebFetchLocal.HttpFetchProvider({
      maxUrlLength: 2048,
      maxResponseBytes: 5_000_000,
      maxPdfBytes: 20_000_000,
      timeoutMs: 50,
      maxRedirects: 5,
      userAgent: 'integration-test',
      // The backstop test targets a loopback server, so opt out of the
      // private-address guard as the provider's own suite does.
      allowPrivateAddresses: true,
    })
    const err = await direct.fetch({ url: slowBase }).then(
      () => undefined,
      (e: unknown) => e as { code?: string },
    )
    expect(err?.code).toBe('WEB_FETCH_TIMEOUT')
  })
})
