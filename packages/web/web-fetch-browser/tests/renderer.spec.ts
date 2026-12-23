import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import { PROXY_NAME } from '../src/egress-proxy.ts'
import { RenderError, Renderer } from '../src/renderer.ts'
import type { BrowserLike, ContextLike, ContextOptions, PageLike, RendererOptions, ResponseLike, RouteLike } from '../src/renderer.ts'

/** A promise settled from outside. */
function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve: (value: T) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

const never = new Promise<never>(() => {})

/** What a fake page does at each step of a render; every step succeeds at once unless scripted. */
interface PageScript {
  /** Runs inside `goto`, with the means to deliver responses as a browser would. */
  goto?: (page: FakePage) => Promise<void>
  idle?: () => Promise<void>
  content?: (page: FakePage) => Promise<string>
  url?: string
}

interface ResponseSpec {
  status?: number
  navigation?: boolean
  /** The frame the request belongs to; the page's top frame unless given. */
  frame?: unknown
  headers?: Record<string, string>
}

class FakePage implements PageLike {
  readonly frame = { name: 'main' }
  readonly gotoCalls: { url: string; waitUntil: string; timeout: number }[] = []
  readonly idleCalls: { state: string; timeout: number }[] = []
  closed = 0
  private readonly listeners: ((response: ResponseLike) => void)[] = []

  constructor(private readonly script: PageScript) {}

  respond(spec: ResponseSpec = {}): void {
    const response: ResponseLike = {
      status: () => spec.status ?? 200,
      headerValue: name => Promise.resolve(spec.headers?.[name] ?? null),
      request: () => ({ resourceType: () => spec.navigation === false ? 'script' : 'document', isNavigationRequest: () => spec.navigation !== false }),
      frame: () => spec.frame ?? this.frame,
    }
    for (const listener of this.listeners) listener(response)
  }

  async goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<unknown> {
    this.gotoCalls.push({ url, ...options })
    if (this.script.goto === undefined) this.respond()
    else await this.script.goto(this)
    return null
  }

  async waitForLoadState(state: 'networkidle', options: { timeout: number }): Promise<void> {
    this.idleCalls.push({ state, ...options })
    await this.script.idle?.()
  }

  content(): Promise<string> {
    return this.script.content?.(this) ?? Promise.resolve('<html><body>rendered</body></html>')
  }

  url(): string {
    return this.script.url ?? 'https://site.test/final'
  }

  mainFrame(): unknown {
    return this.frame
  }

  on(_event: 'response', listener: (response: ResponseLike) => void): unknown {
    this.listeners.push(listener)
    return this
  }

  close(): Promise<void> {
    this.closed += 1
    return Promise.resolve()
  }
}

class FakeContext implements ContextLike {
  readonly pages: FakePage[] = []
  routePattern: string | undefined
  routeHandler: ((route: RouteLike) => void) | undefined
  closed = 0
  private readonly pageListeners: ((page: PageLike) => void)[] = []

  constructor(readonly options: ContextOptions, private readonly script: PageScript, private readonly closing: () => Promise<void>) {}

  route(pattern: string, handler: (route: RouteLike) => void): Promise<void> {
    this.routePattern = pattern
    this.routeHandler = handler
    return Promise.resolve()
  }

  newPage(): Promise<PageLike> {
    const page = new FakePage(this.script)
    this.pages.push(page)
    return Promise.resolve(page)
  }

  on(_event: 'page', listener: (page: PageLike) => void): unknown {
    this.pageListeners.push(listener)
    return this
  }

  /** A page opens in this context that no render asked for. */
  popUp(page: PageLike): void {
    for (const listener of this.pageListeners) listener(page)
  }

  close(): Promise<void> {
    this.closed += 1
    return this.closing()
  }
}

class FakeBrowser implements BrowserLike {
  readonly contexts: FakeContext[] = []
  connected = true
  closed = 0
  script: PageScript = {}
  /** When set, `newContext` waits for it. */
  opening: Promise<void> | undefined
  closing: () => Promise<void> = () => Promise.resolve()
  /** How the contexts this browser opens close. */
  contextClosing: () => Promise<void> = () => Promise.resolve()

  async newContext(options: ContextOptions): Promise<ContextLike> {
    await this.opening
    const context = new FakeContext(options, this.script, this.contextClosing)
    this.contexts.push(context)
    return context
  }

  isConnected(): boolean {
    return this.connected
  }

  version(): string {
    return '161.0.0.0'
  }

  close(): Promise<void> {
    this.closed += 1
    return this.closing()
  }
}

function renderer(browser: FakeBrowser, overrides: Partial<RendererOptions> = {}): Renderer {
  return new Renderer({ launch: () => Promise.resolve(browser), settleMs: 3_000, closeGraceMs: 5_000, onStuck: () => { throw new Error('the browser is not stuck') }, ...overrides })
}

const idle = new AbortController().signal

/** Run a failing render and return what it threw. */
async function failureOf(promise: Promise<unknown>): Promise<RenderError> {
  const error = await promise.then(() => undefined, (reason: unknown) => reason)
  expect(error).toBeInstanceOf(RenderError)
  return error as RenderError
}

describe('a render', () => {
  it('opens a context of its own, loads the URL, and returns the final URL, the status and the HTML', async () => {
    const browser = new FakeBrowser()
    browser.script = { url: 'https://site.test/app#/quotes', content: () => Promise.resolve('<html><body><p>built by a script</p></body></html>') }

    const page = await renderer(browser).render('https://site.test/app', 10_000, idle)

    expect(page).toEqual({ url: 'https://site.test/app#/quotes', statusCode: 200, html: '<html><body><p>built by a script</p></body></html>' })
    expect(browser.contexts).toHaveLength(1)
    const context = browser.contexts[0] as FakeContext
    expect(context.options).toEqual({ acceptDownloads: false, serviceWorkers: 'block' })
    expect(context.pages).toHaveLength(1)
    expect(context.pages[0]?.gotoCalls[0]).toMatchObject({ url: 'https://site.test/app', waitUntil: 'domcontentloaded' })
    expect(context.closed).toBe(1)
  })

  it('gives every render a new context and closes it, so nothing passes from one page to the next', async () => {
    const browser = new FakeBrowser()
    const rendering = renderer(browser)

    await rendering.render('https://a.test/', 10_000, idle)
    await rendering.render('https://b.test/', 10_000, idle)

    expect(browser.contexts).toHaveLength(2)
    expect(browser.contexts.map(context => context.closed)).toEqual([1, 1])
  })

  it('keeps the navigation and the wait for quiet inside the budget', async () => {
    const browser = new FakeBrowser()

    await renderer(browser, { settleMs: 700 }).render('https://site.test/', 5_000, idle)
    await renderer(browser, { settleMs: 9_000 }).render('https://site.test/', 5_000, idle)

    const [first, second] = browser.contexts.map(context => context.pages[0] as FakePage)
    expect(first?.gotoCalls[0]?.timeout).toBeGreaterThan(4_000)
    expect(first?.gotoCalls[0]?.timeout).toBeLessThanOrEqual(5_000)
    expect(first?.idleCalls).toEqual([{ state: 'networkidle', timeout: 700 }])
    // Half a second of the budget is kept for reading the document after the wait.
    expect(second?.idleCalls[0]?.timeout).toBeGreaterThan(3_000)
    expect(second?.idleCalls[0]?.timeout).toBeLessThanOrEqual(4_500)
  })

  it('does not request images, media or fonts, and lets every other request through', async () => {
    const browser = new FakeBrowser()
    await renderer(browser).render('https://site.test/', 10_000, idle)
    const context = browser.contexts[0] as FakeContext
    expect(context.routePattern).toBe('**/*')

    const decide = (type: string, outcome: Promise<void> = Promise.resolve()): string => {
      let decision = ''
      context.routeHandler?.({
        request: () => ({ resourceType: () => type, isNavigationRequest: () => type === 'document' }),
        abort: () => { decision = 'abort'; return outcome },
        continue: () => { decision = 'continue'; return outcome },
      })
      return decision
    }

    expect(['image', 'media', 'font'].map(type => decide(type))).toEqual(['abort', 'abort', 'abort'])
    expect(['document', 'script', 'stylesheet', 'xhr', 'fetch', 'websocket', 'other'].map(type => decide(type))).toEqual(Array.from({ length: 7 }, () => 'continue'))
    // A request held while its page closes is rejected by the browser; that is not an error of the render.
    expect(decide('image', Promise.reject(new Error('Target page, context or browser has been closed')))).toBe('abort')
    expect(decide('script', Promise.reject(new Error('Route is already handled')))).toBe('continue')
    await sleep(0)
  })

  it('closes a page the page opens', async () => {
    const browser = new FakeBrowser()
    const quiet = new FakePage({})
    const gone = new FakePage({})
    gone.close = () => Promise.reject(new Error('the pop-up closed itself'))
    const popUps = [quiet, gone]
    browser.script = {
      goto: (page) => {
        page.respond()
        const context = browser.contexts[0] as FakeContext
        for (const popUp of popUps) context.popUp(popUp)
        return Promise.resolve()
      },
    }

    await renderer(browser).render('https://site.test/', 10_000, idle)

    expect(quiet.closed).toBe(1)
    expect(browser.contexts[0]?.pages[0]?.closed).toBe(0)
  })

  it('reports the status of the last document the top frame loaded', async () => {
    const browser = new FakeBrowser()
    browser.script = {
      goto: (page) => {
        // A check page answers 403, then reloads once its script has passed; a frame and a script load beside it.
        page.respond({ status: 403 })
        page.respond({ status: 200 })
        page.respond({ status: 404, frame: { name: 'an embedded frame' } })
        page.respond({ status: 500, navigation: false })
        return Promise.resolve()
      },
    }

    expect((await renderer(browser).render('https://guarded.test/', 10_000, idle)).statusCode).toBe(200)
  })

  it('reads the page as it is when its requests never stop', async () => {
    const browser = new FakeBrowser()
    browser.script = { idle: () => Promise.reject(Object.assign(new Error('page.waitForLoadState: Timeout 3000ms exceeded.'), { name: 'TimeoutError' })) }

    expect((await renderer(browser).render('https://site.test/', 10_000, idle)).html).toBe('<html><body>rendered</body></html>')
  })
})

describe('a render that gives no page', () => {
  it.each([
    ['a navigation timeout', Object.assign(new Error('page.goto: Timeout 5000ms exceeded.\nnavigating to "https://secret.test/path?token=1"'), { name: 'TimeoutError' }), 'timeout', 'the page did not load within its time budget'],
    ['a refused tunnel', new Error('page.goto: net::ERR_TUNNEL_CONNECTION_FAILED at https://secret.test/path?token=1'), 'navigation_failed', 'the browser could not load the page (net::ERR_TUNNEL_CONNECTION_FAILED)'],
    ['a download', new Error('page.goto: Download is starting'), 'navigation_failed', 'the browser could not load the page'],
  ])('reports %s without the URL the browser put in its message', async (_label, thrown, code, message) => {
    const browser = new FakeBrowser()
    browser.script = { goto: () => Promise.reject(thrown) }

    const failure = await failureOf(renderer(browser).render('https://secret.test/path?token=1', 10_000, idle))

    expect(failure.code).toBe(code)
    expect(failure.message).toBe(message)
    expect(failure.name).toBe('RenderError')
    expect(browser.contexts[0]?.closed).toBe(1)
  })

  it('fails when the browser loaded no document', async () => {
    const browser = new FakeBrowser()
    browser.script = { goto: () => Promise.resolve() }

    const failure = await failureOf(renderer(browser).render('https://site.test/', 10_000, idle))

    expect(failure).toMatchObject({ code: 'navigation_failed', message: 'the browser loaded no document' })
  })

  it('reports as blocked a document that is the egress proxy\'s refusal, and only the proxy\'s', async () => {
    const browser = new FakeBrowser()
    browser.script = { goto: (page) => { page.respond({ status: 403, headers: { 'proxy-status': `${PROXY_NAME}; error=destination_ip_prohibited` } }); return Promise.resolve() } }
    const failure = await failureOf(renderer(browser).render('http://site.test/redirects-inward', 10_000, idle))
    expect(failure).toMatchObject({ code: 'blocked', message: `the egress proxy refused the page's destination (${PROXY_NAME}; error=destination_ip_prohibited)` })

    const other = new FakeBrowser()
    other.script = { goto: (page) => { page.respond({ status: 403, headers: { 'proxy-status': 'some-cdn; error=http_request_denied' } }); return Promise.resolve() } }
    expect((await renderer(other).render('http://site.test/', 10_000, idle)).statusCode).toBe(403)
  })

  it('reports as a failed navigation a document the egress proxy wrote for a destination it could not reach', async () => {
    const browser = new FakeBrowser()
    browser.script = { goto: (page) => { page.respond({ status: 502, headers: { 'proxy-status': `${PROXY_NAME}; error=connection_refused` } }); return Promise.resolve() } }
    const failure = await failureOf(renderer(browser).render('http://down.test/', 10_000, idle))
    expect(failure).toMatchObject({ code: 'navigation_failed', message: `the egress proxy got no answer from the page's destination (${PROXY_NAME}; error=connection_refused)` })
  })

  it('waits no time for a quiet network when the budget leaves none beyond what reading the document needs', async () => {
    const browser = new FakeBrowser()

    await renderer(browser).render('https://site.test/', 400, idle)

    expect(browser.contexts[0]?.pages[0]?.idleCalls).toEqual([{ state: 'networkidle', timeout: 1 }])
  })

  it('counts the time the context took to open against the wait for a quiet network', async () => {
    const browser = new FakeBrowser()
    browser.opening = sleep(300)

    await renderer(browser, { settleMs: 9_000 }).render('https://site.test/', 5_000, idle)

    // 5 s less the 0.3 s the context took and the half second kept for reading the document: 4.2 s,
    // against 4.5 s were the opening not counted. The bound leaves room for a timer that fires early.
    expect(browser.contexts[0]?.pages[0]?.idleCalls[0]?.timeout).toBeLessThanOrEqual(4_300)
  })

  it('fails when the page goes to another document while its HTML is read', async () => {
    const browser = new FakeBrowser()
    browser.script = {
      content: (page) => {
        page.respond({ status: 200 })
        return Promise.resolve('<html><body>the next document</body></html>')
      },
    }

    const failure = await failureOf(renderer(browser).render('https://site.test/', 10_000, idle))

    expect(failure).toMatchObject({ code: 'navigation_failed', message: 'the page went to another document while it was being read' })
  })

  it('ends at its budget when the page never answers, and closes the context', async () => {
    const browser = new FakeBrowser()
    browser.script = { content: () => never }
    const startedAt = performance.now()

    const failure = await failureOf(renderer(browser).render('https://busy.test/', 60, idle))

    expect(failure).toMatchObject({ code: 'timeout', message: 'the page did not load within its time budget' })
    expect(performance.now() - startedAt).toBeLessThan(2_000)
    expect(browser.contexts[0]?.closed).toBe(1)
  })

  it('ends when the caller leaves, and closes the context', async () => {
    const browser = new FakeBrowser()
    browser.script = { goto: () => never }
    const caller = new AbortController()

    const pending = failureOf(renderer(browser).render('https://slow.test/', 10_000, caller.signal))
    await sleep(10)
    caller.abort()

    expect(await pending).toMatchObject({ code: 'aborted' })
    expect(browser.contexts[0]?.closed).toBe(1)
  })

  it('does not start for a caller that already left', async () => {
    const browser = new FakeBrowser()
    const caller = new AbortController()
    caller.abort()

    expect(await failureOf(renderer(browser).render('https://site.test/', 10_000, caller.signal))).toMatchObject({ code: 'aborted' })
    await sleep(10)
    expect(browser.contexts.map(context => [context.pages.length, context.closed])).toEqual([[0, 1]])
  })

  it('closes a context that finished opening after the budget ran out, and loads nothing in it', async () => {
    const browser = new FakeBrowser()
    const opening = deferred()
    browser.opening = opening.promise

    const failure = await failureOf(renderer(browser).render('https://site.test/', 40, idle))
    expect(failure.code).toBe('timeout')
    expect(browser.contexts).toHaveLength(0)

    opening.resolve()
    await sleep(10)
    expect(browser.contexts.map(context => [context.pages.length, context.closed])).toEqual([[0, 1]])
  })
})

describe('closing a context', () => {
  it('is not an error when the context went away with its browser', async () => {
    const browser = new FakeBrowser()
    browser.contextClosing = () => Promise.reject(new Error('Target page, context or browser has been closed'))

    expect((await renderer(browser).render('https://site.test/', 10_000, idle)).statusCode).toBe(200)
    expect(browser.contexts[0]?.closed).toBe(1)
  })

  it('reports a browser that does not open a context within the grace time after the render ended', async () => {
    const browser = new FakeBrowser()
    browser.opening = never
    let stuck = 0

    const failure = await failureOf(renderer(browser, { closeGraceMs: 30, onStuck: () => { stuck += 1 } }).render('https://site.test/', 20, idle))
    expect(failure.code).toBe('timeout')
    expect(stuck).toBe(0)

    await sleep(80)
    expect(stuck).toBe(1)
  })

  it('does not report a browser that is still starting when the render ends', async () => {
    const browser = new FakeBrowser()
    let stuck = 0
    const launch = async (): Promise<FakeBrowser> => {
      await sleep(80)
      return browser
    }
    const rendering = renderer(browser, { launch, closeGraceMs: 20, onStuck: () => { stuck += 1 } })

    expect((await failureOf(rendering.render('https://site.test/', 10, idle))).code).toBe('timeout')
    await sleep(120)

    expect(stuck).toBe(0)
    expect(browser.contexts.map(context => context.closed)).toEqual([1])
  })

  it('reports a browser that does not close a context within the grace time', async () => {
    const browser = new FakeBrowser()
    const closing = deferred()
    let stuck = 0
    browser.contextClosing = () => closing.promise
    const pending = renderer(browser, { closeGraceMs: 30, onStuck: () => { stuck += 1 } }).render('https://site.test/', 10_000, idle)

    await sleep(80)
    expect(stuck).toBe(1)
    closing.resolve()
    expect((await pending).statusCode).toBe(200)
  })
})

describe('the browser a renderer uses', () => {
  it('is started once and shared by renders that arrive together', async () => {
    const browser = new FakeBrowser()
    let launches = 0
    const rendering = renderer(browser, { launch: async () => { launches += 1; await sleep(10); return browser } })

    const pages = await Promise.all([
      rendering.render('https://a.test/', 10_000, idle),
      rendering.render('https://b.test/', 10_000, idle),
      rendering.render('https://c.test/', 10_000, idle),
    ])

    expect(pages).toHaveLength(3)
    expect(launches).toBe(1)
    expect((await rendering.connected()).version()).toBe('161.0.0.0')
    expect(launches).toBe(1)
  })

  it('is started again, once, after it exited', async () => {
    const browsers = [new FakeBrowser(), new FakeBrowser()]
    let launches = 0
    const rendering = renderer(browsers[0] as FakeBrowser, { launch: () => Promise.resolve(browsers[launches++] as FakeBrowser) })
    await rendering.render('https://a.test/', 10_000, idle)
    ;(browsers[0] as FakeBrowser).connected = false

    await Promise.all([rendering.render('https://b.test/', 10_000, idle), rendering.render('https://c.test/', 10_000, idle)])

    expect(launches).toBe(2)
    expect(browsers.map(browser => browser.contexts.length)).toEqual([1, 2])
  })

  it('fails the render when the browser has exited each time it was started', async () => {
    let launches = 0
    const rendering = renderer(new FakeBrowser(), {
      launch: () => {
        launches += 1
        const gone = new FakeBrowser()
        gone.connected = false
        return Promise.resolve(gone)
      },
    })

    const failure = await failureOf(rendering.render('https://a.test/', 10_000, idle))

    expect(failure).toMatchObject({ code: 'internal', message: 'the browser exits as soon as it has started' })
    expect(launches).toBe(2)
  })

  it('fails the renders waiting for a start that failed, and starts again for the next one', async () => {
    const browser = new FakeBrowser()
    let launches = 0
    const rendering = renderer(browser, {
      launch: async () => {
        launches += 1
        await sleep(5)
        if (launches === 1) throw new Error('the sandbox could not start')
        return browser
      },
    })

    const outcomes = await Promise.allSettled([rendering.render('https://a.test/', 10_000, idle), rendering.render('https://b.test/', 10_000, idle)])
    expect(outcomes.map(outcome => outcome.status)).toEqual(['rejected', 'rejected'])
    expect(String((outcomes[0] as PromiseRejectedResult).reason)).toContain('the sandbox could not start')
    expect(launches).toBe(1)

    expect((await rendering.render('https://c.test/', 10_000, idle)).statusCode).toBe(200)
    expect(launches).toBe(2)
  })

  it('is closed by stop, which is harmless without a browser or with one that never started', async () => {
    const browser = new FakeBrowser()
    const rendering = renderer(browser)
    await rendering.stop()
    expect(browser.closed).toBe(0)

    await rendering.render('https://a.test/', 10_000, idle)
    await rendering.stop()
    expect(browser.closed).toBe(1)

    const failing = renderer(browser, { launch: () => Promise.reject(new Error('no browser')) })
    await expect(failing.connected()).rejects.toThrow('no browser')
    const starting = renderer(browser, { launch: () => Promise.reject(new Error('no browser')) })
    const first = starting.connected().catch(() => undefined)
    await starting.stop()
    await first
    expect(browser.closed).toBe(1)
  })
})
