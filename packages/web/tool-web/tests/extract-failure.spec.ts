import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * The outcomes of the two converters that no real page produces on demand: Defuddle or linkedom
 * throwing, and turndown rejecting the whole page. Both libraries are replaced here so each
 * combination of the fallback can be asserted; extract.spec.ts covers them for real.
 */

const defuddle = vi.hoisted(() => vi.fn())
const pageToMarkdown = vi.hoisted(() => vi.fn())

vi.mock('defuddle/node', () => ({ Defuddle: defuddle }))
vi.mock('../src/html-markdown.ts', () => ({
  exceedsConversionDepth: () => false,
  pageToMarkdown,
}))

const { extractArticle, extractPage } = await import('../src/extract.ts')

const URL_UNDER_TEST = 'https://plain.test/page'
const found = (content: string, wordCount: number): object => ({
  content, wordCount, title: 'T', author: '', published: '', site: 'plain.test', domain: 'plain.test',
})

beforeEach(() => {
  defuddle.mockReset()
  pageToMarkdown.mockReset()
})

describe('when the main-content extraction throws', () => {
  it('returns the whole page', async () => {
    defuddle.mockRejectedValue(new Error('unexpected markup'))
    pageToMarkdown.mockReturnValue('whole page')
    expect(await extractArticle('<p>x</p>', URL_UNDER_TEST)).toEqual({ markdown: 'whole page' })
  })

  it('reports the page as unconvertible when the whole-page conversion fails too', async () => {
    defuddle.mockRejectedValue(new Error('unexpected markup'))
    pageToMarkdown.mockReturnValue(undefined)
    expect(await extractArticle('<p>x</p>', URL_UNDER_TEST)).toEqual({})
    expect(extractPage('<p>x</p>')).toEqual({})
  })
})

describe('when the main content is next to nothing', () => {
  it('keeps it when the whole-page conversion fails', async () => {
    defuddle.mockResolvedValue(found('three words here', 3))
    pageToMarkdown.mockReturnValue(undefined)
    expect(await extractArticle('<p>x</p>', URL_UNDER_TEST)).toEqual({ title: 'T', wordCount: 3, markdown: 'three words here' })
  })

  it('keeps it when the whole page is no longer', async () => {
    defuddle.mockResolvedValue(found('three words here', 3))
    pageToMarkdown.mockReturnValue('shorter')
    expect(await extractArticle('<p>x</p>', URL_UNDER_TEST)).toEqual({ title: 'T', wordCount: 3, markdown: 'three words here' })
  })

  it('returns the whole page when that is longer', async () => {
    defuddle.mockResolvedValue(found('three words here', 3))
    pageToMarkdown.mockReturnValue('a whole page with a good deal more text than that')
    expect(await extractArticle('<p>x</p>', URL_UNDER_TEST)).toEqual({ title: 'T', markdown: 'a whole page with a good deal more text than that' })
  })
})

describe('the options Defuddle is given', () => {
  it('turns its async mode off and hands it a fetch that refuses', async () => {
    defuddle.mockResolvedValue(found('x', 1))
    pageToMarkdown.mockReturnValue('x')
    await extractArticle('<p>x</p>', URL_UNDER_TEST)
    const options = defuddle.mock.calls[0]?.[2] as { markdown: boolean; useAsync: boolean; fetch: () => Promise<never> }
    expect(defuddle.mock.calls[0]?.[1]).toBe(URL_UNDER_TEST)
    expect(options.markdown).toBe(true)
    expect(options.useAsync).toBe(false)
    await expect(options.fetch()).rejects.toThrow('page extraction makes no network request')
  })
})
