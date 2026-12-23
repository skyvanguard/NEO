import { describe, expect, it, vi } from 'vitest'
import { Context } from '@neo/cordis'
import { CallId } from '@neo/llm'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@neo/tools'
import WebRuntime from '@neo/web'
import type { WebFetchProvider, WebFetchResult, WebSearchProvider, WebSearchResult } from '@neo/web'
import * as ToolWeb from '@neo/tool-web'
import {
  formatSearchOutput,
  parseSearchArgs,
  presentSearchCall,
  presentSearchResult,
  searchMetaFromValue,
  searchMetaFromResult,
  WEB_SEARCH_MAX_RESULTS,
} from '@neo/tool-web'
import type { ContentBlock } from '@neo/llm'
import type { ToolResult } from '@neo/tools'
import { readFileSync } from 'node:fs'
import { buildPdf } from './pdf-fixture.ts'

const testToolSignal = new AbortController().signal

const available = true

function searchProvider(result: WebSearchResult, isAvailable = available): WebSearchProvider {
  return { id: 'stub-search', available: () => isAvailable, search: () => Promise.resolve(result) }
}

/** A fetch provider that answers every URL from `respond` and records the URLs it was asked for. */
function fetchStub(respond: (url: string) => Omit<WebFetchResult, 'url'>): { provider: WebFetchProvider; requested: string[] } {
  const requested: string[] = []
  const provider: WebFetchProvider = {
    id: 'stub-fetch',
    available: () => available,
    fetch: (request) => {
      requested.push(request.url)
      return Promise.resolve({ url: request.url, ...respond(request.url) })
    },
  }
  return { provider, requested }
}

const textOf = (out: ToolExecutionResult): string => out.content.map(block => block.type === 'text' ? block.text : '').join('')
/** The canonical value of a successful web_fetch call, which the registry carries as opaque JSON. */
const fetchValue = (out: ToolExecutionResult): ToolWeb.WebFetchOutput => out.value as unknown as ToolWeb.WebFetchOutput

/** Mount the real registry, seam, and tool-web; return an executor helper. */
async function mountTools(opts: {
  config?: ToolWeb.Config
  webConfig?: ConstructorParameters<typeof WebRuntime>[1]
  search?: WebSearchProvider
  fetchProvider?: WebFetchProvider
} = {}): Promise<{ ctx: Context; fiber: Awaited<ReturnType<Context['plugin']>>; call: (name: string, args: unknown) => Promise<ToolExecutionResult> }> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(WebRuntime, opts.webConfig ?? {})
  if (opts.search) ctx.web.registerSearchProvider(opts.search)
  if (opts.fetchProvider) ctx.web.registerFetchProvider(opts.fetchProvider)
  const fiber = await ctx.plugin(ToolWeb, opts.config ?? {})
  let counter = 0
  const call = (name: string, args: unknown) => ctx.tools.execute({ signal: testToolSignal, callId: CallId(`call-${++counter}`), name, arguments: args })
  return { ctx, fiber, call }
}

describe('search formatting', () => {
  it('renders content, sources with titles/hostnames, snippets, and a citation reminder', () => {
    const out = formatSearchOutput({
      content: 'an answer', truncated: false,
      sources: [
        { url: 'https://a.test/x', title: 'A', snippet: 'about a', publishedAt: '2026-01-01' },
        { url: 'https://b.test/y' },
      ],
    })
    expect(out).toContain('an answer')
    expect(out).toContain('[A](https://a.test/x) — about a (2026-01-01)')
    expect(out).toContain('[b.test](https://b.test/y)')
    expect(out).toContain('Cite the relevant URLs')
  })

  it('reports no results when there is neither content nor sources', () => {
    expect(formatSearchOutput({ sources: [], truncated: false }))
      .toContain('No results found.')
  })

  it('renders content alone when there are no sources', () => {
    const out = formatSearchOutput({ content: 'just an answer', sources: [], truncated: false })
    expect(out).toContain('just an answer')
    expect(out).not.toContain('No results found.')
    expect(out).not.toContain('Sources:')
  })

  it('notes truncation', () => {
    const out = formatSearchOutput({ sources: [{ url: 'https://a.test' }], truncated: true })
    expect(out).toContain('Showing the first 1 sources')
  })

  it('validates the query', () => {
    expect(() => parseSearchArgs({ query: '   ' })).toThrow('non-empty')
    expect(parseSearchArgs({ query: 'hi' })).toEqual({ query: 'hi' })
  })

  it('maps page, time_range and language to the request fields and leaves omitted ones out', () => {
    expect(parseSearchArgs({ query: 'hi', page: 2, time_range: 'month', language: 'es' }))
      .toEqual({ query: 'hi', page: 2, timeRange: 'month', language: 'es' })
    expect(parseSearchArgs({ query: 'hi', page: 1 })).toEqual({ query: 'hi', page: 1 })
    expect(parseSearchArgs({ query: 'hi', time_range: 'day' })).toEqual({ query: 'hi', timeRange: 'day' })
    expect(parseSearchArgs({ query: 'hi', time_range: 'week' })).toEqual({ query: 'hi', timeRange: 'week' })
    expect(parseSearchArgs({ query: 'hi', language: 'fil' })).toEqual({ query: 'hi', language: 'fil' })
  })

  it('returns a language in the case the backends accept', () => {
    expect(parseSearchArgs({ query: 'hi', language: 'ES' }).language).toBe('es')
    expect(parseSearchArgs({ query: 'hi', language: 'EN-us' }).language).toBe('en-US')
    expect(parseSearchArgs({ query: 'hi', language: 'pt-BR' }).language).toBe('pt-BR')
  })

  it('rejects a page below 1 and a language that is not a language code', () => {
    expect(() => parseSearchArgs({ query: 'hi', page: 0 })).toThrow('page must be 1 or greater')
    expect(() => parseSearchArgs({ query: 'hi', page: -3 })).toThrow('page must be 1 or greater')
    for (const language of ['', 'e', 'spanish', 'es_PY', 'es&categories=files', 'es-', 'zh-Hans-CN', 'es-419', 'en-US\n']) {
      expect(() => parseSearchArgs({ query: 'hi', language }), language).toThrow('language must be a language code such as "es" or "en-US"')
    }
  })

  it('falls back to the raw URL as a source label when the URL is unparseable', () => {
    const out = formatSearchOutput({ truncated: false, sources: [{ url: 'not a url' }] })
    expect(out).toContain('[not a url](not a url)')
  })

  it('presents a search call as a search-kind card titled by the query', () => {
    expect(presentSearchCall({ query: 'find me' })).toEqual({ card: 'generic', title: 'find me', kind: 'search', rawInput: 'find me' })
  })
})

/** Build a completed non-error tool result with the given meta and text content. */
function toolResult(meta: unknown, text = 'body', isError = false): ToolResult {
  const content: ContentBlock[] = [{ type: 'text', text }]
  return { content, isError, ...meta !== undefined ? { meta: meta as never } : {} }
}

describe('web_search presentation meta and result view', () => {
  it('projects sources, answer, and truncation into meta, omitting absent optional fields', () => {
    const meta = searchMetaFromValue({
      content: 'an answer', truncated: true,
      sources: [
        { url: 'https://a.test/x', title: 'A', snippet: 'about a', publishedAt: '2026-01-01' },
        { url: 'https://b.test/y' },
      ],
    })
    expect(meta).toEqual({
      answer: 'an answer',
      truncated: true,
      sources: [
        { url: 'https://a.test/x', title: 'A', snippet: 'about a', publishedAt: '2026-01-01' },
        { url: 'https://b.test/y' },
      ],
    })
  })

  it('omits answer from meta when the provider returned none', () => {
    const meta = searchMetaFromValue({ truncated: false, sources: [{ url: 'https://a.test' }] })
    expect(meta).toEqual({ truncated: false, sources: [{ url: 'https://a.test' }] })
  })

  it('round-trips projected meta back to a typed search meta', () => {
    const value = {
      content: 'ans', truncated: false,
      sources: [{ url: 'https://a.test', title: 'A', snippet: 's', publishedAt: '2026-01-01' }],
    }
    expect(searchMetaFromResult(searchMetaFromValue(value))).toEqual({
      answer: 'ans', truncated: false,
      sources: [{ url: 'https://a.test', title: 'A', snippet: 's', publishedAt: '2026-01-01' }],
    })
  })

  it('presents a completed search as a web/search card carrying the structured sources, titled by the query', () => {
    const meta = searchMetaFromValue({
      content: 'an answer', truncated: true,
      sources: [{ url: 'https://a.test', title: 'A', snippet: 'snip', publishedAt: '2026-07-20' }],
    })
    expect(presentSearchResult({ query: 'q' }, toolResult(meta, 'rendered'))).toEqual({
      card: 'web',
      kind: 'search',
      title: 'q',
      answer: 'an answer',
      truncated: true,
      sources: [{ url: 'https://a.test', title: 'A', snippet: 'snip', publishedAt: '2026-07-20' }],
    })
  })

  it('omits the answer from the view when meta carries none', () => {
    const meta = searchMetaFromValue({ truncated: false, sources: [{ url: 'https://a.test' }] })
    const view = presentSearchResult({ query: 'q' }, toolResult(meta))
    expect(view).toBeDefined()
    expect(view && 'answer' in view).toBe(false)
    expect(view && 'content' in view).toBe(false)
  })

  it('falls back to the generic card on an error result', () => {
    const meta = searchMetaFromValue({ truncated: false, sources: [{ url: 'https://a.test' }] })
    expect(presentSearchResult({ query: 'q' }, toolResult(meta, 'body', true))).toBeUndefined()
  })

  it('falls back to the generic card on absent or malformed meta', () => {
    expect(presentSearchResult({ query: 'q' }, toolResult(undefined))).toBeUndefined()
    expect(searchMetaFromResult(undefined)).toBeUndefined()
    expect(searchMetaFromResult(null)).toBeUndefined()
    expect(searchMetaFromResult('nope')).toBeUndefined()
    expect(searchMetaFromResult([])).toBeUndefined()
    expect(searchMetaFromResult({})).toBeUndefined()
    expect(searchMetaFromResult({ sources: 'x', truncated: false })).toBeUndefined()
    expect(searchMetaFromResult({ sources: [], truncated: 'no' })).toBeUndefined()
    expect(searchMetaFromResult({ sources: [], truncated: false, answer: 1 })).toBeUndefined()
    expect(searchMetaFromResult({ sources: [null], truncated: false })).toBeUndefined()
    expect(searchMetaFromResult({ sources: [{ url: 1 }], truncated: false })).toBeUndefined()
    expect(searchMetaFromResult({ sources: [{ url: 'u', title: 2 }], truncated: false })).toBeUndefined()
    expect(searchMetaFromResult({ sources: [{ url: 'u', snippet: 2 }], truncated: false })).toBeUndefined()
    expect(searchMetaFromResult({ sources: [{ url: 'u', publishedAt: 2 }], truncated: false })).toBeUndefined()
  })

  it('accepts an empty source list as valid meta', () => {
    expect(searchMetaFromResult({ sources: [], truncated: false })).toEqual({ sources: [], truncated: false })
  })
})

describe('tool-web registration', () => {
  it('registers both tools by default', async () => {
    const { fiber, ctx } = await mountTools()
    const names = ctx.tools.schemas().map(s => s.name)
    expect(names).toContain('web_search')
    expect(names).toContain('web_fetch')
    expect(ctx.tools.executionMode({ signal: testToolSignal, callId: CallId('search-safe'), name: 'web_search', arguments: { query: 'q' } }))
      .toEqual({ kind: 'parallel' })
    expect(ctx.tools.executionMode({ signal: testToolSignal, callId: CallId('fetch-safe'), name: 'web_fetch', arguments: { url: 'https://a.test' } }))
      .toEqual({ kind: 'parallel' })
    await fiber.dispose()
    expect(ctx.tools.schemas().map(s => s.name)).not.toContain('web_search')
  })

  it('registers only enabled tools', async () => {
    const { fiber, ctx } = await mountTools({ config: { search: true, fetch: false } })
    const names = ctx.tools.schemas().map(s => s.name)
    expect(names).toContain('web_search')
    expect(names).not.toContain('web_fetch')
    await fiber.dispose()
  })

  it('registers only web_fetch when search is disabled', async () => {
    const { fiber, ctx } = await mountTools({ config: { search: false, fetch: true } })
    const names = ctx.tools.schemas().map(s => s.name)
    expect(names).not.toContain('web_search')
    expect(names).toContain('web_fetch')
    await fiber.dispose()
  })

  it('registers web_search even when no provider is available (schema follows enablement, not availability)', async () => {
    const { fiber, ctx, call } = await mountTools()
    expect(ctx.tools.schemas().map(s => s.name)).toContain('web_search')
    // No provider is registered: the schema stays visible and execution reports
    // the structured unavailability instead.
    const out = await call('web_search', { query: 'q' })
    expect(out.error?.info?.code).toBe('WEB_PROVIDER_UNAVAILABLE')
    await fiber.dispose()
  })

  it('contributes prompt sections for the enabled tools', async () => {
    const { fiber, ctx } = await mountTools()
    const prompt = await ctx.systemPrompt.assemble()
    const text = prompt.sections.map(s => s.text).join('\n')
    expect(text).toContain('Use the web_search tool to discover current information on the web. It returns an optional answer plus a list of source URLs. Follow up with web_fetch when you need the full content of a specific result, and cite the relevant URLs as markdown links.')
    expect(text).toContain('Use the web_fetch tool to read a specific HTTP(S) URL (for example a result from web_search). It returns the main content of a web page as markdown, or the text of a PDF, one part at a time: when the result says more follows, call it again with the start it gives. Cite the URL as a markdown link when you use its content.')
    await fiber.dispose()
  })

  it('does not advertise web_fetch in search-only prompt guidance', async () => {
    const { fiber, ctx } = await mountTools({ config: { search: true, fetch: false } })
    const prompt = await ctx.systemPrompt.assemble()
    const text = prompt.sections.map(s => s.text).join('\n')
    expect(text).toContain('Use the returned source snippets when available')
    expect(text).not.toContain('web_fetch')
    await fiber.dispose()
  })
})

describe('tool-web execution through the real registry', () => {
  it('executes web_search and formats the result', async () => {
    const result: WebSearchResult = {
      content: 'answer', truncated: false,
      sources: [{ url: 'https://a.test', title: 'A', snippet: 'snip', publishedAt: '2026-07-20' }],
    }
    const { fiber, call } = await mountTools({ webConfig: { searchProvider: 'stub-search' }, search: searchProvider(result) })
    const out = await call('web_search', { query: 'q' })
    expect(out.isError).toBe(false)
    expect(out.value).toEqual(result)
    expect(out.content.map(b => b.type === 'text' ? b.text : '').join('')).toContain('[A](https://a.test)')
    await fiber.dispose()
  })

  it('projects the search sources into the tool result meta and derives its web/search view', async () => {
    const result: WebSearchResult = {
      content: 'answer', truncated: true,
      sources: [{ url: 'https://a.test', title: 'A', snippet: 'snip', publishedAt: '2026-07-20' }],
    }
    const { ctx, fiber, call } = await mountTools({ webConfig: { searchProvider: 'stub-search' }, search: searchProvider(result) })
    const out = await call('web_search', { query: 'q' })
    expect(out.meta).toEqual({
      answer: 'answer', truncated: true,
      sources: [{ url: 'https://a.test', title: 'A', snippet: 'snip', publishedAt: '2026-07-20' }],
    })
    const view = ctx.tools.get('web_search')?.presentResult?.({ query: 'q' }, { content: out.content, isError: out.isError, ...out.meta !== undefined ? { meta: out.meta } : {} })
    expect(view).toMatchObject({ card: 'web', kind: 'search', truncated: true, answer: 'answer' })
    await fiber.dispose()
  })

  it('projects the fetch summary into the tool result meta and derives its web/fetch view', async () => {
    const fetchProvider = {
      id: 'stub-fetch',
      available: () => available,
      fetch: (request: { url: string }) => Promise.resolve({
        url: request.url, statusCode: 200, body: { kind: 'text' as const, content: 'ok' }, truncated: true,
      }),
    }
    const { ctx, fiber, call } = await mountTools({ webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider })
    const out = await call('web_fetch', { url: 'https://a.test' })
    expect(out.meta).toEqual({ url: 'https://a.test', statusCode: 200, truncated: true })
    const view = ctx.tools.get('web_fetch')?.presentResult?.({ url: 'https://a.test' }, { content: out.content, isError: out.isError, ...out.meta !== undefined ? { meta: out.meta } : {} })
    expect(view).toMatchObject({ card: 'web', kind: 'fetch', url: 'https://a.test', statusCode: 200, truncated: true })
    await fiber.dispose()
  })

  it('surfaces a structured WebError when no provider is available', async () => {
    const { fiber, call } = await mountTools()
    const out = await call('web_search', { query: 'q' })
    expect(out.isError).toBe(true)
    expect(out.error?.info?.code).toBe('WEB_PROVIDER_UNAVAILABLE')
    await fiber.dispose()
  })

  it('surfaces WEB_PROVIDER_AMBIGUOUS for multiple unconfigured providers', async () => {
    const { ctx, fiber, call } = await mountTools({ search: searchProvider({ sources: [], truncated: false }) })
    ctx.web.registerSearchProvider({ id: 'other', available: () => available, search: () => Promise.resolve({ sources: [], truncated: false }) })
    const out = await call('web_search', { query: 'q' })
    expect(out.isError).toBe(true)
    expect(out.error?.info?.code).toBe('WEB_PROVIDER_AMBIGUOUS')
    await fiber.dispose()
  })

  it('rejects invalid arguments with a structured INVALID_ARGS error', async () => {
    const { fiber, call } = await mountTools({ webConfig: { searchProvider: 'stub-search' }, search: searchProvider({ sources: [], truncated: false }) })
    const out = await call('web_search', { query: 123 })
    expect(out.isError).toBe(true)
    expect(out.error?.info?.code).toBe('INVALID_ARGS')
    await fiber.dispose()
  })

  it('has no default export (namespace plugin export shape)', () => {
    expect('default' in ToolWeb).toBe(false)
  })

  it('executes web_fetch, forwarding the url (no timeout param) and the abort signal to the seam', async () => {
    const seen: { request?: { url: string }; signal?: AbortSignal | undefined } = {}
    const fetchProvider = {
      id: 'stub-fetch',
      available: () => available,
      fetch: (request: { url: string }, signal?: AbortSignal) => {
        seen.request = request
        seen.signal = signal
        return Promise.resolve({ url: request.url, statusCode: 200, body: { kind: 'text' as const, content: 'ok' }, truncated: false })
      },
    }
    const { ctx, fiber } = await mountTools({ webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider })
    const controller = new AbortController()
    const out = await ctx.tools.execute({ callId: CallId('fetch-1'), name: 'web_fetch', arguments: { url: 'https://a.test' }, signal: controller.signal })
    expect(out.isError).toBe(false)
    expect(out.value).toEqual({
      url: 'https://a.test',
      statusCode: 200,
      kind: 'text',
      content: 'ok',
      start: 0,
      totalChars: 2,
      truncated: false,
    })
    // The model schema exposes no timeout, and start/max_chars/format never reach the seam: the
    // tool forwards only the url; the tool-call budget is owned by the timeout policy over exec.signal.
    expect(seen.request).toEqual({ url: 'https://a.test' })
    expect(seen.signal).toBe(controller.signal)
    await fiber.dispose()
  })

  it('forwards the required caller signal to web_fetch', async () => {
    const seen: { signal?: AbortSignal | undefined; passedSignal?: boolean } = {}
    const fetchProvider = {
      id: 'stub-fetch',
      available: () => available,
      fetch: (request: { url: string }, signal?: AbortSignal) => {
        seen.passedSignal = signal !== undefined
        seen.signal = signal
        return Promise.resolve({ url: request.url, statusCode: 200, body: { kind: 'text' as const, content: 'ok' }, truncated: false })
      },
    }
    const { ctx, fiber } = await mountTools({ webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider })
    const out = await ctx.tools.execute({ signal: testToolSignal, callId: CallId('fetch-2'), name: 'web_fetch', arguments: { url: 'https://a.test' } })
    expect(out.isError).toBe(false)
    expect(out.value).toEqual({
      url: 'https://a.test',
      statusCode: 200,
      kind: 'text',
      content: 'ok',
      start: 0,
      totalChars: 2,
      truncated: false,
    })
    expect(seen.passedSignal).toBe(true)
    expect(seen.signal).toBe(testToolSignal)
    await fiber.dispose()
  })

  it('forwards page, time_range and language to the seam with the source cap', async () => {
    const seen: import('@neo/web').WebSearchRequest[] = []
    const provider: WebSearchProvider = {
      id: 'stub-search',
      available: () => available,
      search: (request) => { seen.push(request); return Promise.resolve({ sources: [], truncated: false }) },
    }
    const { fiber, call } = await mountTools({ webConfig: { searchProvider: 'stub-search' }, search: provider })
    await call('web_search', { query: 'q', page: 2, time_range: 'year', language: 'es' })
    await call('web_search', { query: 'q' })
    expect(seen).toEqual([
      { query: 'q', page: 2, timeRange: 'year', language: 'es', maxResults: WEB_SEARCH_MAX_RESULTS },
      { query: 'q', maxResults: WEB_SEARCH_MAX_RESULTS },
    ])
    await fiber.dispose()
  })

  it('rejects refinements outside their domain before any search runs', async () => {
    const search = vi.fn(() => Promise.resolve({ sources: [], truncated: false }))
    const { fiber, call } = await mountTools({
      webConfig: { searchProvider: 'stub-search' },
      search: { id: 'stub-search', available: () => available, search },
    })
    const text = (out: ToolExecutionResult): string => out.content.map(b => b.type === 'text' ? b.text : '').join('')
    const schemaRejected = [
      await call('web_search', { query: 'q', time_range: 'decade' }),
      await call('web_search', { query: 'q', page: 1.5 }),
      await call('web_search', { query: 'q', language: 7 }),
    ]
    for (const out of schemaRejected) expect(out.error?.info?.code).toBe('INVALID_ARGS')
    expect(text(await call('web_search', { query: 'q', page: 0 }))).toBe('Error: page must be 1 or greater')
    expect(text(await call('web_search', { query: 'q', language: 'spanish' })))
      .toBe('Error: language must be a language code such as "es" or "en-US"')
    expect(search).not.toHaveBeenCalled()
    await fiber.dispose()
  })

  it('executes web_search, forwarding the abort signal to the seam', async () => {
    const seen: { signal?: AbortSignal | undefined } = {}
    const provider: WebSearchProvider = {
      id: 'stub-search',
      available: () => available,
      search: (_request, signal) => { seen.signal = signal; return Promise.resolve({ sources: [], truncated: false }) },
    }
    const { ctx, fiber } = await mountTools({ webConfig: { searchProvider: 'stub-search' }, search: provider })
    const controller = new AbortController()
    await ctx.tools.execute({ callId: CallId('search-1'), name: 'web_search', arguments: { query: 'q' }, signal: controller.signal })
    expect(seen.signal).toBe(controller.signal)
    await fiber.dispose()
  })
})

describe('searchMaxResults is plugin config', () => {
  it('forwards the default cap to the seam when unconfigured', async () => {
    const seen: { maxResults?: number | undefined } = {}
    const provider: WebSearchProvider = {
      id: 'stub-search',
      available: () => available,
      search: (request) => { seen.maxResults = request.maxResults; return Promise.resolve({ sources: [], truncated: false }) },
    }
    const { fiber, call } = await mountTools({ webConfig: { searchProvider: 'stub-search' }, search: provider })
    await call('web_search', { query: 'q' })
    expect(seen.maxResults).toBe(WEB_SEARCH_MAX_RESULTS)
    await fiber.dispose()
  })

  it('forwards a configured cap to the seam, which enforces it', async () => {
    const sources = Array.from({ length: 5 }, (_, i) => ({ url: `https://s${i}.test` }))
    const provider: WebSearchProvider = {
      id: 'stub-search',
      available: () => available,
      search: () => Promise.resolve({ sources, truncated: false }),
    }
    const { fiber, call } = await mountTools({ config: { searchMaxResults: 2 }, webConfig: { searchProvider: 'stub-search' }, search: provider })
    const out = await call('web_search', { query: 'q' })
    expect(out.isError).toBe(false)
    const body = out.content.map(b => b.type === 'text' ? b.text : '').join('')
    expect(body).toContain('https://s1.test')
    expect(body).not.toContain('https://s2.test')
    expect(body).toContain('Showing the first 2 sources.')
    await fiber.dispose()
  })

  it.each([
    ['zero', 0],
    ['negative', -3],
    ['fractional', 1.5],
  ])('rejects a %s searchMaxResults at load', async (_label, value) => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(WebRuntime, {})
    await expect(ctx.plugin(ToolWeb, { searchMaxResults: value }))
      .rejects.toThrow(/tool-web: searchMaxResults must be a positive integer/)
  })
})

describe('tool-call timeout budget is plugin config', () => {
  it('attaches the default 30s budget to web_fetch and web_search', async () => {
    const { fiber, ctx } = await mountTools()
    expect(ctx.tools.get('web_fetch')?.timeoutMs).toBe(30_000)
    expect(ctx.tools.get('web_search')?.timeoutMs).toBe(30_000)
    await fiber.dispose()
  })

  it('honors per-tool timeout overrides from config', async () => {
    const { fiber, ctx } = await mountTools({ config: { fetchTimeoutMs: 60_000, searchTimeoutMs: 10_000 } })
    expect(ctx.tools.get('web_fetch')?.timeoutMs).toBe(60_000)
    expect(ctx.tools.get('web_search')?.timeoutMs).toBe(10_000)
    await fiber.dispose()
  })

  it.each([
    ['fetchTimeoutMs', { fetchTimeoutMs: 0 }],
    ['searchTimeoutMs', { searchTimeoutMs: -5 }],
  ])('rejects a non-positive-integer %s at load', async (key, config) => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(WebRuntime, {})
    await expect(ctx.plugin(ToolWeb, config))
      .rejects.toThrow(new RegExp(`tool-web: ${key} must be a positive integer`))
  })
})

describe('web_fetch through the real registry and the real extraction worker', () => {
  const ARTICLE = `<html><head><title>Tides</title></head><body><nav><a href="/">Home</a></nav><article><h1>Tides</h1><p>${'The sea rises and falls. '.repeat(40)}</p></article></body></html>`

  it('declares url, start, max_chars and format, with a description that says the page comes in parts', async () => {
    const { fiber, ctx } = await mountTools()
    const schema = ctx.tools.schemas().find(tool => tool.name === 'web_fetch')
    expect(schema?.description).toBe('Fetch an HTTP(S) URL and return its main content as markdown, one part at a time. Reads PDFs too.')
    expect(schema?.parameters).toEqual({
      type: 'object',
      properties: {
        url: { type: 'string', description: 'The HTTP(S) URL to fetch.' },
        start: { type: 'integer', description: 'Character offset to read from (default 0).' },
        max_chars: { type: 'integer', description: 'Most characters to return (default 30000, max 100000).' },
        format: { type: 'string', enum: ['markdown', 'raw'], description: 'markdown (default): main content. raw: an HTML page as received.' },
      },
      required: ['url'],
    })
    await fiber.dispose()
  })

  it('gives a direct call and a program the same extracted page: one value, and a text built from it', async () => {
    const { provider } = fetchStub(() => ({ statusCode: 200, truncated: false, body: { kind: 'html', content: ARTICLE } }))
    const { fiber, call } = await mountTools({ webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider: provider })
    const out = await call('web_fetch', { url: 'https://a.test/tides' })
    expect(out.isError).toBe(false)
    const value = fetchValue(out)
    expect(value).toMatchObject({ url: 'https://a.test/tides', statusCode: 200, kind: 'markdown', title: 'Tides', start: 0, truncated: false })
    expect(value.wordCount).toBeGreaterThan(190)
    expect(value.content).toContain('The sea rises and falls.')
    expect(value.content).not.toContain('Home')
    expect(value.totalChars).toBe(value.content.length)
    expect(value.next).toBeUndefined()
    expect(textOf(out)).toBe(`Fetched https://a.test/tides (HTTP 200)\nTitle: Tides\nWords: ${value.wordCount}\n\n${value.content}`)
    await fiber.dispose()
  })

  it('returns the HTML as received with format raw', async () => {
    const { provider } = fetchStub(() => ({ statusCode: 200, truncated: false, body: { kind: 'html', content: ARTICLE } }))
    const { fiber, call } = await mountTools({ webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider: provider })
    const out = await call('web_fetch', { url: 'https://a.test/tides', format: 'raw' })
    expect(out.value).toMatchObject({ kind: 'html', content: ARTICLE, totalChars: ARTICLE.length })
    expect(textOf(out)).toBe(`Fetched https://a.test/tides (HTTP 200)\n\n${ARTICLE}`)
    await fiber.dispose()
  })

  it('reads a long page in parts from one fetch, and fetches again for a new read from the start', async () => {
    const lines = Array.from({ length: 4_000 }, (_, index) => `line ${index} of the page`).join('\n')
    const { provider, requested } = fetchStub(() => ({ statusCode: 200, truncated: false, body: { kind: 'text', content: lines } }))
    const { fiber, call } = await mountTools({ webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider: provider })

    const first = await call('web_fetch', { url: 'https://a.test/long' })
    const firstValue = fetchValue(first)
    expect(firstValue).toMatchObject({ start: 0, totalChars: lines.length, next: 30_000 })
    expect(textOf(first)).toContain(`(Characters 0-30000 of ${lines.length}. More follows: call web_fetch again with the same url and start=30000.)`)
    expect(first.meta).toEqual({ url: 'https://a.test/long', statusCode: 200, truncated: true })

    let read = firstValue.content
    for (let next = firstValue.next; next !== undefined;) {
      const part = fetchValue(await call('web_fetch', { url: 'https://a.test/long', start: next }))
      read += part.content
      next = part.next
    }
    expect(read).toBe(lines)
    // Every later part came from the document read by the first call.
    expect(requested).toEqual(['https://a.test/long'])

    await call('web_fetch', { url: 'https://a.test/long' })
    expect(requested).toHaveLength(2)
    await fiber.dispose()
  })

  it('remembers a document for the session that read it, and fetches again for another session', async () => {
    const lines = Array.from({ length: 4_000 }, (_, index) => `line ${index} of the page`).join('\n')
    const { provider, requested } = fetchStub(() => ({ statusCode: 200, truncated: false, body: { kind: 'text', content: lines } }))
    const { ctx, fiber } = await mountTools({ webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider: provider })
    type Reader = NonNullable<Parameters<typeof ctx.tools.execute>[0]['agent']>
    let counter = 0
    const callAs = (session: string, args: unknown): Promise<ToolExecutionResult> => ctx.tools.execute({
      signal: testToolSignal, callId: CallId(`reader-${++counter}`), name: 'web_fetch', arguments: args, agent: { id: session } as Reader,
    })

    const first = fetchValue(await callAs('session-a', { url: 'https://a.test/long?token=once' }))
    expect(fetchValue(await callAs('session-a', { url: 'https://a.test/long?token=once', start: first.next })).start).toBe(30_000)
    expect(requested).toHaveLength(1)
    // One registration serves every session, and the same request from another one is a new fetch, not session a's snapshot.
    expect(fetchValue(await callAs('session-b', { url: 'https://a.test/long?token=once', start: first.next })).start).toBe(30_000)
    expect(requested).toHaveLength(2)
    await fiber.dispose()
  })

  it('fetches the page when a later part is asked for and the document is not remembered', async () => {
    const { provider, requested } = fetchStub(() => ({ statusCode: 200, truncated: false, body: { kind: 'text', content: '0123456789' } }))
    const { fiber, call } = await mountTools({ webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider: provider })
    const out = await call('web_fetch', { url: 'https://a.test/cold', start: 4, max_chars: 3 })
    expect(out.value).toMatchObject({ content: '456', start: 4, next: 7, totalChars: 10 })
    expect(requested).toEqual(['https://a.test/cold'])
    await fiber.dispose()
  })

  it('reports a start past the end, and arguments outside their range, as tool errors', async () => {
    const { provider, requested } = fetchStub(() => ({ statusCode: 200, truncated: false, body: { kind: 'text', content: '0123456789' } }))
    const { fiber, call } = await mountTools({ webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider: provider })
    const past = await call('web_fetch', { url: 'https://a.test/short', start: 50 })
    expect(past.isError).toBe(true)
    expect(textOf(past)).toContain('start 50 is past the end of the text (10 characters)')
    requested.length = 0
    for (const args of [{ url: 'https://a.test', start: -1 }, { url: 'https://a.test', max_chars: 100_001 }, { url: 'https://a.test', format: 'html' }, { url: 'https://a.test', start: 1.5 }]) {
      expect((await call('web_fetch', args)).isError).toBe(true)
    }
    expect(requested).toEqual([])
    await fiber.dispose()
  })

  it('returns a non-2xx response as a result, not an error', async () => {
    const { provider } = fetchStub(() => ({ statusCode: 404, truncated: false, body: { kind: 'html', content: '<html><body><h1>Not Found</h1><p>No such page.</p></body></html>' } }))
    const { fiber, call } = await mountTools({ webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider: provider })
    const out = await call('web_fetch', { url: 'https://a.test/missing' })
    expect(out.isError).toBe(false)
    expect(out.value).toMatchObject({ statusCode: 404, kind: 'markdown', content: '# Not Found\n\nNo such page.' })
    expect(textOf(out)).toContain('Fetched https://a.test/missing (HTTP 404)')
    await fiber.dispose()
  })

  it('falls back to the HTML as received when extraction cannot finish within its budget', async () => {
    // One millisecond is less than a worker needs to start, so both attempts time out.
    const { provider } = fetchStub(() => ({ statusCode: 200, truncated: false, body: { kind: 'html', content: ARTICLE } }))
    const { ctx, fiber, call } = await mountTools({ config: { fetchExtractTimeoutMs: 1 }, webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider: provider })
    const warn = vi.spyOn(ctx.logger, 'warn')
    const out = await call('web_fetch', { url: 'https://a.test/tides', max_chars: 100_000 })
    expect(out.isError).toBe(false)
    expect(out.value).toMatchObject({ kind: 'html', content: ARTICLE })
    expect(textOf(out)).toContain('(This page could not be converted to markdown; the text above is its HTML as received.)')
    // The model reads a fallback; the host's log is where each worker that did not reply is named.
    const lost = 'web_fetch: an extraction worker ended without a reply: Error: extraction exceeded its 1 ms budget'
    expect(warn.mock.calls).toEqual([[lost], [lost]])
    await fiber.dispose()
  })

  it('ends with a web error, leaving no worker behind, when the call is aborted during extraction', async () => {
    const controller = new AbortController()
    const provider: WebFetchProvider = {
      id: 'stub-fetch',
      available: () => available,
      fetch: (request) => {
        // Aborted between the download and the extraction: the worker must not outlive the call.
        setTimeout(() => { controller.abort(new Error('turn cancelled')) }, 50)
        return Promise.resolve({ url: request.url, statusCode: 200, truncated: false, body: { kind: 'html', content: `${'<div><p>text</p>'.repeat(400)}${'<p>more text</p>'.repeat(200_000)}` } })
      },
    }
    const { ctx, fiber } = await mountTools({ webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider: provider })
    const out = await ctx.tools.execute({ signal: controller.signal, callId: CallId('fetch-abort'), name: 'web_fetch', arguments: { url: 'https://a.test/huge' } })
    expect(out.isError).toBe(true)
    expect(out.error?.info?.code).toBe('WEB_ABORTED')
    await fiber.dispose()
  })
})

describe('web_fetch reads a PDF through the real registry and the real extraction worker', () => {
  type MountedPdf = Awaited<ReturnType<typeof mountTools>> & { requested: string[] }

  /** Mount the tools over a fetch provider that answers every URL with one PDF. */
  async function mountPdf(file: Uint8Array, config: ToolWeb.Config = {}): Promise<MountedPdf> {
    // A fresh copy per fetch, as a provider hands over the bytes it has just downloaded.
    const { provider, requested } = fetchStub(() => ({ statusCode: 200, truncated: false, body: { kind: 'pdf', bytes: file.slice() } }))
    return { ...await mountTools({ config, webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider: provider }), requested }
  }

  it('returns the text under page markers, with the page count and the metadata the document states', async () => {
    const file = buildPdf({ pages: [['Tides', 'The sea rises and falls.'], ['It does so twice a day.']], title: 'On tides', author: 'Ada Marsh' })
    const { fiber, call } = await mountPdf(file)
    const out = await call('web_fetch', { url: 'https://a.test/tides.pdf' })
    expect(out.isError).toBe(false)
    const content = '[Page 1 of 2]\n\nTides\nThe sea rises and falls.\n\n[Page 2 of 2]\n\nIt does so twice a day.'
    expect(out.value).toEqual({
      url: 'https://a.test/tides.pdf', statusCode: 200, kind: 'pdf', title: 'On tides', author: 'Ada Marsh', pages: 2,
      content, start: 0, totalChars: content.length, truncated: false,
    })
    expect(textOf(out)).toBe(`Fetched https://a.test/tides.pdf (HTTP 200)\nTitle: On tides\nAuthor: Ada Marsh · Pages: 2\n\n${content}`)
    // format raw has nothing else to return for a PDF: its bytes are not text.
    expect((await call('web_fetch', { url: 'https://a.test/tides.pdf', format: 'raw' })).value).toMatchObject({ kind: 'pdf', content })
    await fiber.dispose()
  })

  it('reads a long PDF in parts from one fetch, the page markers saying where each part is', async () => {
    const pages = Array.from({ length: 60 }, (_, page) => Array.from({ length: 40 }, (_unused, line) => `Page ${page + 1}, line ${line + 1}: the report goes on.`))
    const { fiber, call, requested } = await mountPdf(buildPdf({ pages }))
    const first = fetchValue(await call('web_fetch', { url: 'https://a.test/report.pdf' }))
    expect(first).toMatchObject({ kind: 'pdf', pages: 60, start: 0, next: 30_000, truncated: false })
    expect(first.content.startsWith('[Page 1 of 60]\n\nPage 1, line 1: the report goes on.')).toBe(true)

    let text = first.content
    for (let next = first.next; next !== undefined;) {
      const part = fetchValue(await call('web_fetch', { url: 'https://a.test/report.pdf', start: next }))
      text += part.content
      next = part.next
    }
    expect(text).toHaveLength(first.totalChars)
    expect(text.match(/^\[Page \d+ of 60\]$/gm)).toHaveLength(60)
    expect(text.endsWith('Page 60, line 40: the report goes on.')).toBe(true)
    expect(requested).toEqual(['https://a.test/report.pdf'])
    await fiber.dispose()
  })

  it('stops at the configured page limit and says the text ends before the document does', async () => {
    const { fiber, call } = await mountPdf(buildPdf({ pages: [['First.'], ['Second.'], ['Third.']] }), { fetchPdfMaxPages: 2 })
    const out = await call('web_fetch', { url: 'https://a.test/long.pdf' })
    expect(out.value).toMatchObject({ kind: 'pdf', pages: 3, truncated: true, content: '[Page 1 of 3]\n\nFirst.\n\n[Page 2 of 3]\n\nSecond.' })
    expect(textOf(out).endsWith('(Only part of the text of this PDF is returned, so it ends before the document does.)')).toBe(true)
    expect(out.meta).toEqual({ url: 'https://a.test/long.pdf', statusCode: 200, truncated: true })
    await fiber.dispose()
  })

  it('says a PDF without a text layer has none, instead of returning an empty result', async () => {
    const { fiber, call } = await mountPdf(buildPdf({ pages: [[], [], []] }))
    const out = await call('web_fetch', { url: 'https://a.test/scan.pdf' })
    expect(out.isError).toBe(true)
    expect(out.error?.info?.code).toBe('WEB_PDF_NO_TEXT')
    expect(textOf(out)).toContain('no text could be read from this PDF (pages read: 3 of 3): it is probably a scan, and web_fetch does not read images')
    await fiber.dispose()
  })

  it('says a password-protected PDF is password-protected, and a damaged one is not readable', async () => {
    const locked = await mountPdf(new Uint8Array(readFileSync(new URL('./fixtures/locked.pdf', import.meta.url))))
    const refused = await locked.call('web_fetch', { url: 'https://a.test/locked.pdf' })
    expect(refused.error?.info?.code).toBe('WEB_PDF_UNREADABLE')
    expect(textOf(refused)).toContain('could not read this PDF: it is password-protected')
    await locked.fiber.dispose()

    const damaged = await mountPdf(new Uint8Array(Buffer.from('%PDF-1.4\nnothing that follows is a PDF')))
    const failed = await damaged.call('web_fetch', { url: 'https://a.test/damaged.pdf' })
    expect(failed.error?.info?.code).toBe('WEB_PDF_UNREADABLE')
    expect(textOf(failed)).toContain('could not read this PDF: it is not a readable PDF (InvalidPDFException: Invalid PDF structure.)')
    await damaged.fiber.dispose()
  })

  it('fails with the budget it exceeded when the worker cannot finish in time, and logs the worker it lost', async () => {
    // One millisecond is less than a worker needs to start.
    const { ctx, fiber, call } = await mountPdf(buildPdf({ pages: [['First.']] }), { fetchExtractTimeoutMs: 1 })
    const warn = vi.spyOn(ctx.logger, 'warn')
    const out = await call('web_fetch', { url: 'https://a.test/slow.pdf' })
    expect(out.error?.info?.code).toBe('WEB_PDF_UNREADABLE')
    expect(textOf(out)).toContain('could not read this PDF: extraction exceeded its 1 ms budget')
    expect(warn.mock.calls).toEqual([['web_fetch: an extraction worker ended without a reply: Error: extraction exceeded its 1 ms budget']])
    await fiber.dispose()
  })

  it('returns the pages before a damaged one, and says the document was not read to its end', async () => {
    const { fiber, call } = await mountPdf(buildPdf({ pages: [['First.'], ['Second.'], ['Third.']], damagedPage: 2 }))
    const out = await call('web_fetch', { url: 'https://a.test/damaged.pdf' })
    expect(out.value).toMatchObject({ kind: 'pdf', pages: 3, truncated: true, content: '[Page 1 of 3]\n\nFirst.\n\n[Page 2 of 3]\n\nSecond.' })
    expect(textOf(out)).toContain('(Only part of the text of this PDF is returned, so it ends before the document does.)')
    await fiber.dispose()
  })
})

describe('the extraction limits are plugin config', () => {
  it.each([
    ['fetchExtractTimeoutMs', { fetchExtractTimeoutMs: 0 }],
    ['fetchExtractTimeoutMs', { fetchExtractTimeoutMs: 1.5 }],
    ['fetchExtractMemoryMb', { fetchExtractMemoryMb: -1 }],
    ['fetchPdfMaxPages', { fetchPdfMaxPages: 0 }],
  ])('rejects a non-positive-integer %s at load', async (key, config) => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(WebRuntime, {})
    await expect(ctx.plugin(ToolWeb, config))
      .rejects.toThrow(new RegExp(`tool-web: ${key} must be a positive integer`))
  })

  it('rejects an extraction budget longer than a timer can wait, which Node would turn into one millisecond', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(WebRuntime, {})
    await expect(ctx.plugin(ToolWeb, { fetchExtractTimeoutMs: 2_147_483_648 }))
      .rejects.toThrow('tool-web: fetchExtractTimeoutMs must be no greater than 2147483647')
    const fiber = await ctx.plugin(ToolWeb, { fetchExtractTimeoutMs: 2_147_483_647 })
    await fiber.dispose()
  })

  it('loads a config that still sets the removed fetchMaxOutputChars, and ignores it', async () => {
    const { provider } = fetchStub(() => ({ statusCode: 200, truncated: false, body: { kind: 'text', content: 'x'.repeat(500) } }))
    // A deployed cordis.yml may still carry the key; it must neither fail the load nor cut the result.
    const legacy = { fetchMaxOutputChars: 100 } as ToolWeb.Config
    const { fiber, call } = await mountTools({ config: legacy, webConfig: { fetchProvider: 'stub-fetch' }, fetchProvider: provider })
    expect(fetchValue(await call('web_fetch', { url: 'https://a.test' })).content).toHaveLength(500)
    await fiber.dispose()
  })

  it('exposes the defaults it applies', () => {
    expect(ToolWeb.DEFAULT_FETCH_EXTRACT_TIMEOUT_MS).toBe(15_000)
    expect(ToolWeb.DEFAULT_FETCH_EXTRACT_MEMORY_MB).toBe(512)
    expect(ToolWeb.DEFAULT_FETCH_PDF_MAX_PAGES).toBe(500)
  })
})
