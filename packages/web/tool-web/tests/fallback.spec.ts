import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@neo/cordis'
import { CallId } from '@neo/llm'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime, { type ToolExecutionResult } from '@neo/tools'
import WebRuntime, { WebError } from '@neo/web'
import type { WebFetchBody, WebFetchProvider, WebFetchResult } from '@neo/web'
import * as ToolWeb from '@neo/tool-web'
import type { WebDocument } from '@neo/tool-web'
import {
  SECOND_READING_MIN_FETCH_MS,
  SECOND_READING_RETURN_MARGIN_MS,
  secondReading,
  secondReadingBudget,
  wantsSecondReading,
} from '../src/fallback.ts'
import type { FirstReading, SecondReadingHost } from '../src/fallback.ts'
import { MIN_READABLE_WORDS, hasReadableText } from '../src/readable.ts'

/** A page whose text is built by its script: what a plain client receives. */
const SHELL_HTML = '<!doctype html><html><head><title>App</title><script src="/app.js"></script></head>'
  + '<body><div id="root"></div><noscript>Enable JavaScript to run this app.</noscript></body></html>'

/** All the extraction finds in {@link SHELL_HTML}: its title. */
const SHELL_TEXT = 'App'

const words = (count: number): string => Array.from({ length: count }, (_, index) => `word${index}`).join(' ')

/** The same page after its script ran: what a browser's document holds. */
const RENDERED_HTML = `<!doctype html><html><head><title>App</title></head><body><main><article><h1>Quotes</h1><p>${words(120)}</p></article></main></body></html>`

/** A page a plain client reads without help. */
const ARTICLE_HTML = `<!doctype html><html><head><title>Post</title><script src="/analytics.js"></script></head><body><article><h1>Post</h1><p>${words(200)}</p></article></body></html>`

const html = (content: string): WebFetchBody => ({ kind: 'html', content })

interface Stub {
  readonly provider: WebFetchProvider
  readonly requested: string[]
}

/** A fetch provider with a fixed id that answers from `respond` and records the URLs it was asked for. */
type Respond = (url: string, signal: AbortSignal | undefined) => Promise<WebFetchResult> | WebFetchResult

function stub(id: string, respond: Respond, isAvailable = true): Stub {
  const requested: string[] = []
  return {
    requested,
    provider: {
      id,
      available: () => isAvailable,
      fetch: async (request, signal) => {
        requested.push(request.url)
        return await respond(request.url, signal)
      },
    },
  }
}

const page = (url: string, content: string, statusCode = 200): WebFetchResult =>
  ({ url, statusCode, body: html(content), truncated: false })

const textOf = (out: ToolExecutionResult): string => out.content.map(block => block.type === 'text' ? block.text : '').join('')
const valueOf = (out: ToolExecutionResult): ToolWeb.WebFetchOutput => out.value as unknown as ToolWeb.WebFetchOutput

/** Mount the registry, the seam with both providers, and tool-web. */
async function mount(plain: Stub, browser: Stub | undefined, opts: { fallback?: boolean; config?: Partial<ToolWeb.Config> } = {}): Promise<{
  ctx: Context
  call: (args: unknown, signal?: AbortSignal) => Promise<ToolExecutionResult>
}> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(WebRuntime, { fetchProvider: 'http', ...opts.fallback === false ? {} : { fetchFallbackProvider: 'browser' } })
  ctx.web.registerFetchProvider(plain.provider)
  if (browser !== undefined) ctx.web.registerFetchProvider(browser.provider)
  await ctx.plugin(ToolWeb, Object.assign({ search: false }, opts.config))
  let counter = 0
  const call = (args: unknown, signal = new AbortController().signal): Promise<ToolExecutionResult> =>
    ctx.tools.execute({ signal, callId: CallId(`call-${++counter}`), name: 'web_fetch', arguments: args })
  return { ctx, call }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('readable text', () => {
  it('needs forty words, counted between white space', () => {
    expect(MIN_READABLE_WORDS).toBe(40)
    expect(hasReadableText('')).toBe(false)
    expect(hasReadableText(' \n\t ')).toBe(false)
    expect(hasReadableText(words(39))).toBe(false)
    expect(hasReadableText(words(40))).toBe(true)
    expect(hasReadableText(`\n${words(4000)}\n`)).toBe(true)
  })

  it('counts each character of a script written without spaces as a word', () => {
    expect(hasReadableText('日本語の文章'.repeat(6))).toBe(false)
    expect(hasReadableText('日本語の文章'.repeat(7))).toBe(true)
    expect(hasReadableText('한국어'.repeat(14))).toBe(true)
    expect(hasReadableText(`${words(30)} 这是一个没有空格的句子`)).toBe(true)
    expect(hasReadableText(`${words(30)} 这是一个`)).toBe(false)
  })
})

describe('when a second reading is wanted', () => {
  const thin: WebDocument = { url: 'https://a.test/', statusCode: 200, kind: 'markdown', text: 'Enable JavaScript to run this app.', truncated: false }
  const result = (statusCode: number, body: WebFetchBody = html(SHELL_HTML)): WebFetchResult => ({ url: 'https://a.test/', statusCode, body, truncated: false })

  it('wants one for a converted HTML page with next to no text and a script', () => {
    expect(wantsSecondReading(result(200), 'markdown', thin)).toBe(true)
    expect(wantsSecondReading(result(204), 'markdown', { ...thin, text: '' })).toBe(true)
    expect(wantsSecondReading(result(200, html('<SCRIPT>go()</SCRIPT><p>hi</p>')), 'markdown', thin)).toBe(true)
  })

  it('wants one for the statuses a site answers a program with, and for no other status outside 2xx', () => {
    for (const status of [401, 403, 429, 503]) expect(wantsSecondReading(result(status), 'markdown', thin), String(status)).toBe(true)
    for (const status of [199, 301, 400, 404, 410, 500, 502]) expect(wantsSecondReading(result(status), 'markdown', thin), String(status)).toBe(false)
  })

  it('never wants one for a raw request, a body that is not HTML, or HTML that was not converted', () => {
    expect(wantsSecondReading(result(200), 'raw', { ...thin, kind: 'html' })).toBe(false)
    expect(wantsSecondReading(result(200, { kind: 'text', content: '<script>' }), 'markdown', { ...thin, kind: 'text' })).toBe(false)
    expect(wantsSecondReading(result(200, { kind: 'pdf', bytes: new Uint8Array() }), 'markdown', { ...thin, kind: 'pdf' })).toBe(false)
    expect(wantsSecondReading(result(200), 'markdown', { ...thin, kind: 'html' })).toBe(false)
  })

  it('never wants one for a page with readable text, or a short page without a script', () => {
    expect(wantsSecondReading(result(200), 'markdown', { ...thin, text: words(40) })).toBe(false)
    expect(wantsSecondReading(result(200, html('<p>Moved. See the new address.</p>')), 'markdown', thin)).toBe(false)
    expect(wantsSecondReading(result(403, html('<h1>403 Forbidden</h1><hr>nginx')), 'markdown', thin)).toBe(false)
    // The word "script" in text, or a tag that only starts with it, is not a script element.
    expect(wantsSecondReading(result(200, html('<p>the &lt;script&gt; tag</p><scripted></scripted>')), 'markdown', thin)).toBe(false)
  })
})

describe('the budget of a second reading', () => {
  it('takes the margin off, promises the extraction its whole budget, and gives the provider the rest', () => {
    expect(SECOND_READING_RETURN_MARGIN_MS).toBe(1_000)
    expect(SECOND_READING_MIN_FETCH_MS).toBe(2_000)
    // The default tool budget of 30 s, a first reading that took 2 s, the default extraction budget.
    expect(secondReadingBudget(28_000, 15_000)).toEqual({ attemptMs: 27_000, fetchMs: 12_000 })
    // A 60 s tool budget leaves the provider 42 s.
    expect(secondReadingBudget(58_000, 15_000)).toEqual({ attemptMs: 57_000, fetchMs: 42_000 })
  })

  it('is refused when the provider would get less than the shortest useful fetch', () => {
    expect(secondReadingBudget(18_000, 15_000)).toEqual({ attemptMs: 17_000, fetchMs: 2_000 })
    expect(secondReadingBudget(17_999, 15_000)).toBeUndefined()
    expect(secondReadingBudget(500, 15_000)).toBeUndefined()
    expect(secondReadingBudget(-10, 15_000)).toBeUndefined()
  })
})

describe('web_fetch with a fallback fetch provider', () => {
  it('returns the second reading of a page whose text a script builds, asking each provider once', async () => {
    const plain = stub('http', () => page('https://app.test/quotes', SHELL_HTML))
    const browser = stub('browser', url => page(url, RENDERED_HTML))
    const { call } = await mount(plain, browser)

    const out = await call({ url: 'http://app.test/quotes' })

    expect(out.isError).toBeFalsy()
    const value = valueOf(out)
    expect(value.kind).toBe('markdown')
    expect(value.statusCode).toBe(200)
    expect(value.content).toContain('word119')
    expect(value.url).toBe('https://app.test/quotes')
    expect(textOf(out)).toContain('Fetched https://app.test/quotes (HTTP 200)')
    expect(plain.requested).toEqual(['http://app.test/quotes'])
    // The browser is asked for the URL the first reading ended on, after its same-host redirect.
    expect(browser.requested).toEqual(['https://app.test/quotes'])
  })

  it('reads a later part from the remembered second reading without asking either provider again', async () => {
    const plain = stub('http', url => page(url, SHELL_HTML))
    const browser = stub('browser', url => page(url, RENDERED_HTML))
    const { call } = await mount(plain, browser)

    const first = valueOf(await call({ url: 'https://app.test/quotes', max_chars: 200 }))
    expect(first.next).toBe(200)
    const second = valueOf(await call({ url: 'https://app.test/quotes', start: first.next, max_chars: 200 }))

    expect(second.start).toBe(200)
    expect(second.totalChars).toBe(first.totalChars)
    expect(second.content).toContain('word')
    expect(plain.requested).toHaveLength(1)
    expect(browser.requested).toHaveLength(1)
  })

  it('gets through a refusal: a 403 challenge page becomes the page a browser is shown', async () => {
    const plain = stub('http', url => page(url, '<html><head><title>Just a moment...</title><script>challenge()</script></head><body></body></html>', 403))
    const browser = stub('browser', url => page(url, RENDERED_HTML))
    const { call } = await mount(plain, browser)

    const value = valueOf(await call({ url: 'https://guarded.test/package' }))

    expect(value.statusCode).toBe(200)
    expect(value.content).toContain('word119')
  })

  it('does not ask the browser for a page that already reads well, a raw request, or a body that is not HTML', async () => {
    const browser = stub('browser', url => page(url, RENDERED_HTML))
    const readable = await mount(stub('http', url => page(url, ARTICLE_HTML)), browser)
    expect(valueOf(await readable.call({ url: 'https://a.test/post' })).content).toContain('word199')

    const raw = await mount(stub('http', url => page(url, SHELL_HTML)), browser)
    expect(valueOf(await raw.call({ url: 'https://a.test/app', format: 'raw' })).content).toBe(SHELL_HTML)

    const json = await mount(stub('http', url => ({ url, statusCode: 200, body: { kind: 'text', content: '{"a":"<script>"}' }, truncated: false })), browser)
    expect(valueOf(await json.call({ url: 'https://a.test/data.json' })).content).toBe('{"a":"<script>"}')

    expect(browser.requested).toEqual([])
  })

  it('behaves as without the feature when the deployment names no fallback provider', async () => {
    const browser = stub('browser', url => page(url, RENDERED_HTML))
    const respond = (url: string): WebFetchResult => page(url, SHELL_HTML)
    const withFeatureOff = await mount(stub('http', respond), browser, { fallback: false })
    const withoutBrowser = await mount(stub('http', respond), undefined, { fallback: false })

    const off = await withFeatureOff.call({ url: 'https://app.test/quotes' })
    const never = await withoutBrowser.call({ url: 'https://app.test/quotes' })

    expect(off).toEqual(never)
    expect(valueOf(off).content).toBe(SHELL_TEXT)
    expect(browser.requested).toEqual([])
  })

  it('does not ask the browser when the tool-call budget leaves it no time', async () => {
    const plain = stub('http', url => page(url, SHELL_HTML))
    const browser = stub('browser', url => page(url, RENDERED_HTML))
    // 17 s minus the margin and the 15 s promised to the extraction is under the shortest useful fetch.
    const { call } = await mount(plain, browser, { config: { fetchTimeoutMs: 17_000 } })

    expect(valueOf(await call({ url: 'https://app.test/quotes' })).content).toBe(SHELL_TEXT)
    expect(browser.requested).toEqual([])
  })

  it.each([
    ['is not running', stub('browser', url => page(url, RENDERED_HTML), false), 'WebError: configured web provider "browser" is registered but unavailable'],
    ['fails', stub('browser', () => { throw new WebError('the render service did not answer', 'WEB_PROVIDER_ERROR') }), 'WebError: the render service did not answer'],
  ])('returns the first reading, and logs why, when the browser %s', async (_label, browser, logged) => {
    const plain = stub('http', url => page(url, SHELL_HTML))
    const { ctx, call } = await mount(plain, browser)
    const warn = vi.spyOn(ctx.logger, 'warn')

    const out = await call({ url: 'https://app.test/quotes' })

    expect(out.isError).toBeFalsy()
    expect(valueOf(out)).toMatchObject({ statusCode: 200, kind: 'markdown', content: SHELL_TEXT })
    expect(warn.mock.calls).toEqual([[`web_fetch: the fallback fetch provider gave no page, the first reading is returned: ${logged}`]])
  })

  it('returns the first reading when the fallback provider is not registered at all', async () => {
    const { call } = await mount(stub('http', url => page(url, SHELL_HTML)), undefined)
    expect(valueOf(await call({ url: 'https://app.test/quotes' })).content).toBe(SHELL_TEXT)
  })

  it.each([
    ['answers with a status outside 2xx', (url: string): WebFetchResult => page(url, RENDERED_HTML, 403)],
    ['returns a body that is not HTML', (url: string): WebFetchResult => ({ url, statusCode: 200, body: { kind: 'text', content: words(500) }, truncated: false })],
    ['finds no more text than the first reading', (url: string): WebFetchResult => page(url, '<html><head><title>App</title></head><body></body></html>')],
  ])('keeps the first reading when the browser %s', async (_label, respond) => {
    const plain = stub('http', url => page(url, SHELL_HTML, 403))
    const browser = stub('browser', respond)
    const { call } = await mount(plain, browser)

    const value = valueOf(await call({ url: 'https://app.test/quotes' }))

    expect(value).toMatchObject({ statusCode: 403, kind: 'markdown', content: SHELL_TEXT })
    expect(browser.requested).toHaveLength(1)
  })
})

describe('a second reading on its own', () => {
  const firstDocument: WebDocument = { url: 'https://app.test/', statusCode: 200, kind: 'markdown', text: 'Enable JavaScript.', truncated: false }
  const first = (remainingMs: number): FirstReading => ({ result: page('https://app.test/', SHELL_HTML), document: firstDocument, format: 'markdown', remainingMs })
  const limits = { timeoutMs: 15_000, memoryMb: 512, pdfMaxPages: 10 }

  function host(fetchFallback: SecondReadingHost['fetchFallback'], overrides: Partial<SecondReadingHost> = {}): SecondReadingHost & { failures: unknown[]; lost: unknown[] } {
    const failures: unknown[] = []
    const lost: unknown[] = []
    return {
      failures,
      lost,
      fetchFallback,
      limits,
      reportExtractionFailure: (failure) => { lost.push(failure) },
      reportFailure: (failure) => { failures.push(failure) },
      ...overrides,
    }
  }

  /** A fallback fetch that never answers and rejects with the signal's reason once it is aborted. */
  const hanging = (seen: AbortSignal[]): SecondReadingHost['fetchFallback'] => (_request, signal) => {
    seen.push(signal)
    return new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => { reject(signal.reason as Error) }, { once: true })
    })
  }

  it('gives up on a provider that outlasts its share of the budget, and keeps the first reading', async () => {
    vi.useFakeTimers()
    const seen: AbortSignal[] = []
    const reading = host(hanging(seen))
    // 28 s left: the provider's share is 28 - 1 (margin) - 15 (extraction) = 12 s.
    const pending = secondReading(first(28_000), new AbortController().signal, reading)

    await vi.advanceTimersByTimeAsync(11_999)
    expect(seen[0]?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)

    expect(await pending).toBeUndefined()
    expect(seen[0]?.aborted).toBe(true)
    expect(reading.failures).toHaveLength(1)
    expect(String(reading.failures[0])).toContain('WEB_SECOND_READING_TIMEOUT')
  })

  it('ends with the call when the caller cancels while the provider is asked', async () => {
    const seen: AbortSignal[] = []
    const reading = host(hanging(seen))
    const caller = new AbortController()
    const pending = secondReading(first(28_000), caller.signal, reading)
    const cancelled = new Error('cancelled by the user')

    caller.abort(cancelled)

    await expect(pending).rejects.toBe(cancelled)
    expect(reading.failures).toEqual([])
  })

  it('does not wait for a provider that ignores its signal', async () => {
    vi.useFakeTimers()
    const reading = host(() => new Promise(() => { /* a name lookup that never returns */ }))
    const pending = secondReading(first(28_000), new AbortController().signal, reading)

    await vi.advanceTimersByTimeAsync(12_000)

    expect(await pending).toBeUndefined()
    expect(String(reading.failures[0])).toContain('WEB_SECOND_READING_TIMEOUT')
  })

  it('takes a second reading below the floor only when it is longer than a first one the site served as a page', async () => {
    const short = '<!doctype html><html><head><title>Status</title></head><body><main><p>All systems are working today.</p></main></body></html>'
    const reading = host(() => Promise.resolve(page('https://app.test/', short)))

    const served = await secondReading(first(28_000), new AbortController().signal, reading)
    expect(served?.kind === 'markdown' && served.text).toContain('All systems are working today.')

    const refused: FirstReading = { ...first(28_000), result: page('https://app.test/', SHELL_HTML, 403) }
    expect(await secondReading(refused, new AbortController().signal, reading)).toBeUndefined()

    const longer: FirstReading = { ...first(28_000), document: { ...firstDocument, text: 'Enable JavaScript to run this app, or open the status page of this service in a browser that runs scripts.' } }
    expect(await secondReading(longer, new AbortController().signal, reading)).toBeUndefined()
    expect(reading.failures).toEqual([])
    // Three extractions in real workers: more than the default test time on a loaded host.
  }, 30_000)

  it('does not ask the provider for a caller that had already cancelled', async () => {
    const asked: string[] = []
    const reading = host((request) => { asked.push(request.url); return new Promise(() => { /* never answers */ }) })
    const caller = new AbortController()
    const cancelled = new Error('cancelled by the user')
    caller.abort(cancelled)

    await expect(secondReading(first(28_000), caller.signal, reading)).rejects.toBe(cancelled)
    expect(asked).toEqual([])
  })

  it('does not take HTML that could not be converted for a better reading', async () => {
    // A 1 ms extraction budget ends both conversions, so the second document is its HTML as received.
    const reading = host(() => Promise.resolve(page('https://app.test/', RENDERED_HTML)), { limits: { ...limits, timeoutMs: 1 } })

    expect(await secondReading(first(28_000), new AbortController().signal, reading)).toBeUndefined()

    expect(reading.lost).toHaveLength(2)
    expect(reading.failures).toEqual([])
  })

  it('asks nothing when the first reading needs no second one or the budget is spent', async () => {
    const asked: string[] = []
    const reading = host((request) => { asked.push(request.url); return Promise.resolve(undefined) })
    const good: FirstReading = { ...first(28_000), document: { ...firstDocument, text: words(60) } }

    expect(await secondReading(good, new AbortController().signal, reading)).toBeUndefined()
    expect(await secondReading(first(17_000), new AbortController().signal, reading)).toBeUndefined()
    expect(asked).toEqual([])

    expect(await secondReading(first(28_000), new AbortController().signal, reading)).toBeUndefined()
    expect(asked).toEqual(['https://app.test/'])
  })
})
