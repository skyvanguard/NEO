import { readFileSync } from 'node:fs'
import { Defuddle } from 'defuddle/node'
import { parseHTML } from 'linkedom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { extractArticle, extractPage } from '../src/extract.ts'

/**
 * The extraction functions run in-process here, against the real Defuddle, linkedom and turndown.
 * Production runs the same functions in the worker thread (see extraction.spec.ts); the failure
 * combinations no real page produces on demand are in extract-failure.spec.ts.
 */

const fixtureText = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')
const article = fixtureText('article.html')
const videoPage = fixtureText('video-page.html')
const words = (count: number): string => Array.from({ length: count }, (_, index) => `word${index}`).join(' ')

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('main-content extraction', () => {
  it('returns the article as markdown with the metadata the page states', async () => {
    const reply = await extractArticle(article, 'https://harbour.test/tides')
    expect(reply).toMatchObject({
      title: 'How tides work',
      author: 'Ada Marsh',
      site: 'Harbour Notes',
      published: '2024-03-09T08:00:00Z',
    })
    expect(reply.wordCount).toBeGreaterThan(150)
    expect(reply.markdown).toContain('## Spring and neap tides')
    expect(reply.markdown).toContain('[tide tables](https://harbour.test/tables)')
    expect(reply.markdown).not.toContain('Popular posts')
    expect(reply.markdown).not.toContain('About this site')
    expect(reply.markdown).not.toContain('Subscribe to the newsletter')
  })

  it('leaves out metadata the page does not state, including a site that is only the host name', async () => {
    const reply = await extractArticle(`<html><body><article><p>${words(80)}</p></article></body></html>`, 'https://plain.test/post')
    expect(reply).toEqual({ wordCount: 80, markdown: words(80) })
  })

  it('keeps each metadata field on one bounded line', async () => {
    const title = `Line one\n   line two ${'x'.repeat(400)}`
    const html = `<html><head><title>${title}</title></head><body><article><p>${words(80)}</p></article></body></html>`
    const reply = await extractArticle(html, 'https://plain.test/post')
    expect(reply.title).toHaveLength(300)
    expect(reply.title?.startsWith('Line one line two xxx')).toBe(true)
  })
})

describe('never worse than the whole page', () => {
  it('returns the whole page when the main content is next to nothing and the page has more', async () => {
    // A link list has no article in it: the extraction keeps a fragment, the conversion keeps it all.
    const links = Array.from({ length: 30 }, (_, index) => `<li><a href="/item/${index}">Item number ${index}</a></li>`).join('')
    const html = `<html><head><title>Index of items</title></head><body><nav><ul>${links}</ul></nav><p>Short note.</p></body></html>`
    const reply = await extractArticle(html, 'https://plain.test/index')
    expect(reply.markdown).toContain('[Item number 29](/item/29)')
    expect(reply.markdown).toContain('Short note.')
    expect(reply.title).toBe('Index of items')
    // The word count describes the extracted main content, which is not what is returned here.
    expect(reply.wordCount).toBeUndefined()
  })

  it('keeps a short main content that is the whole page', async () => {
    const reply = await extractArticle('<html><body><p>Only these four words.</p></body></html>', 'https://plain.test/short')
    expect(reply).toEqual({ wordCount: 4, markdown: 'Only these four words.' })
  })

  it('returns what little text a page built by JavaScript has, and empty markdown when it has none', async () => {
    // The whole-page conversion keeps the <title> text, so it is the longer of two near-empty results.
    const shell = '<div id="root"></div><script src="/app.js"></script>'
    expect(await extractArticle(`<html><head><title>App</title></head><body>${shell}</body></html>`, 'https://plain.test/app'))
      .toEqual({ title: 'App', markdown: 'App' })
    expect(await extractArticle(`<html><body>${shell}</body></html>`, 'https://plain.test/app')).toEqual({ markdown: '' })
  })

  it('does not attempt a page nested too deeply to convert', async () => {
    const deep = `${'<div>'.repeat(5_000)}x`
    expect(await extractArticle(deep, 'https://plain.test/deep')).toEqual({})
    expect(extractPage(deep)).toEqual({})
  })

  it('converts the whole page on request', () => {
    expect(extractPage('<nav>Menu</nav><h1>Title</h1><p>Body</p>')).toEqual({ markdown: 'Menu\n\n# Title\n\nBody' })
  })
})

describe('extraction makes no network request', () => {
  const VIDEO_URL = 'https://www.youtube.com/watch?v=abc123'

  it('requests nothing for a page whose site extractor fetches a transcript by default', async () => {
    const globalFetch = vi.fn(() => Promise.reject(new Error('no network in tests')))
    vi.stubGlobal('fetch', globalFetch)
    const reply = await extractArticle(videoPage, VIDEO_URL)
    expect(globalFetch).not.toHaveBeenCalled()
    expect(reply.markdown).toContain('bowline')
  })

  it('control: the same page makes Defuddle request a third party when its async mode is left on', async () => {
    // This is what `useAsync: false` turns off. Without this control the test above would pass
    // just as well on a page that never triggers a request.
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const requested: string[] = []
    const recordingFetch = (input: unknown): Promise<never> => {
      requested.push(String(input))
      return Promise.reject(new Error('no network in tests'))
    }
    await Defuddle(parseHTML(videoPage).document, VIDEO_URL, { markdown: true, fetch: recordingFetch })
    expect(requested.length).toBeGreaterThan(0)
    expect(requested.every(url => new URL(url).hostname.endsWith('youtube.com'))).toBe(true)
  })
})
