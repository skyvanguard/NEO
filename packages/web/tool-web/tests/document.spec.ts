import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebFetchResult } from '@neo/web'
import type { WebDocument } from '../src/document.ts'

/**
 * How a fetched body becomes a document, with the worker replaced so that each way an extraction
 * can end is produced on demand. extraction.spec.ts runs the real worker.
 */

const runExtraction = vi.hoisted(() => vi.fn())
vi.mock('../src/extraction.ts', () => ({ runExtraction }))

const { DocumentCache, documentFromFetch } = await import('../src/document.ts')

const LIMITS = { timeoutMs: 9_001, memoryMb: 64, pdfMaxPages: 40 }
const signal = new AbortController().signal
const html = (content: string, truncated = false): WebFetchResult => ({
  url: 'https://a.test/page', statusCode: 200, truncated, body: { kind: 'html', content },
})

beforeEach(() => {
  runExtraction.mockReset()
})

describe('bodies that are not HTML', () => {
  it.each(['markdown', 'raw'] as const)('returns a text body unchanged with format %s, without a worker', async (format) => {
    const result: WebFetchResult = { url: 'https://a.test/data.json', statusCode: 404, truncated: true, body: { kind: 'text', content: '{"a":1}' } }
    expect(await documentFromFetch(result, format, LIMITS, signal))
      .toEqual({ url: 'https://a.test/data.json', statusCode: 404, truncated: true, kind: 'text', text: '{"a":1}' })
    expect(runExtraction).not.toHaveBeenCalled()
  })
})

describe('HTML bodies', () => {
  it('returns the HTML as received with format raw, without a worker', async () => {
    expect(await documentFromFetch(html('<p>x</p>'), 'raw', LIMITS, signal))
      .toEqual({ url: 'https://a.test/page', statusCode: 200, truncated: false, kind: 'html', text: '<p>x</p>' })
    expect(runExtraction).not.toHaveBeenCalled()
  })

  it('returns the extracted markdown and metadata, asking for the main content with the full budget', async () => {
    runExtraction.mockResolvedValue({ markdown: '# T\n\nbody', title: 'T', author: 'A', wordCount: 2 })
    expect(await documentFromFetch(html('<h1>T</h1><p>body</p>', true), 'markdown', LIMITS, signal)).toEqual({
      url: 'https://a.test/page', statusCode: 200, truncated: true, kind: 'markdown', text: '# T\n\nbody', title: 'T', author: 'A', wordCount: 2,
    })
    expect(runExtraction).toHaveBeenCalledTimes(1)
    expect(runExtraction).toHaveBeenCalledWith({ kind: 'article', html: '<h1>T</h1><p>body</p>', url: 'https://a.test/page' }, LIMITS, signal)
  })

  it('falls back to the whole-page conversion on half the budget when the first worker fails', async () => {
    runExtraction.mockRejectedValueOnce(new Error('extraction exceeded its 9001 ms budget')).mockResolvedValueOnce({ markdown: 'whole page' })
    expect(await documentFromFetch(html('<p>x</p>'), 'markdown', LIMITS, signal)).toMatchObject({ kind: 'markdown', text: 'whole page' })
    expect(runExtraction).toHaveBeenNthCalledWith(2, { kind: 'page', html: '<p>x</p>' }, { ...LIMITS, timeoutMs: 4_501 }, signal)
  })

  it('returns the HTML as received when both workers fail', async () => {
    runExtraction.mockRejectedValue(new Error('the extraction worker exited with code 1 before replying'))
    expect(await documentFromFetch(html('<p>x</p>'), 'markdown', LIMITS, signal)).toMatchObject({ kind: 'html', text: '<p>x</p>' })
    expect(runExtraction).toHaveBeenCalledTimes(2)
  })

  it('returns the HTML as received when the worker reports the page as unconvertible', async () => {
    runExtraction.mockResolvedValue({})
    expect(await documentFromFetch(html('<div>'.repeat(600)), 'markdown', LIMITS, signal)).toMatchObject({ kind: 'html', text: '<div>'.repeat(600) })
    expect(runExtraction).toHaveBeenCalledTimes(1)
  })

  it('stops with WEB_ABORTED, and tries nothing else, when the caller aborts during extraction', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    runExtraction.mockImplementation(() => {
      controller.abort(reason)
      return Promise.reject(reason)
    })
    await expect(documentFromFetch(html('<p>x</p>'), 'markdown', LIMITS, controller.signal))
      .rejects.toMatchObject({ name: 'WebError', code: 'WEB_ABORTED', message: 'web fetch aborted', cause: reason })
    expect(runExtraction).toHaveBeenCalledTimes(1)
  })
})

describe('PDF bodies', () => {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46])
  const pdf: WebFetchResult = { url: 'https://a.test/paper.pdf', statusCode: 200, truncated: false, body: { kind: 'pdf', bytes } }

  it.each(['markdown', 'raw'] as const)('returns the text with its page count and metadata, with format %s', async (format) => {
    runExtraction.mockResolvedValue({ text: '[Page 1 of 2]\n\none\n\n[Page 2 of 2]\n\ntwo', pages: 2, pagesRead: 2, title: 'Paper', author: 'A. Marsh' })
    expect(await documentFromFetch(pdf, format, LIMITS, signal)).toEqual({
      url: 'https://a.test/paper.pdf', statusCode: 200, kind: 'pdf', pages: 2, truncated: false, title: 'Paper', author: 'A. Marsh',
      text: '[Page 1 of 2]\n\none\n\n[Page 2 of 2]\n\ntwo',
    })
    // Sixty percent of the budget for reading pages; the rest is for the reply to arrive.
    expect(runExtraction).toHaveBeenCalledWith({ kind: 'pdf', data: bytes, maxPages: 40, softBudgetMs: 5_400 }, LIMITS, signal)
  })

  it('marks the document truncated when the reading stopped before the last page', async () => {
    runExtraction.mockResolvedValue({ text: '[Page 1 of 900]\n\none', pages: 900, pagesRead: 40 })
    expect(await documentFromFetch(pdf, 'markdown', LIMITS, signal)).toMatchObject({ kind: 'pdf', pages: 900, truncated: true })
  })

  it('fails with what is wrong when the file cannot be read', async () => {
    runExtraction.mockResolvedValue({ unreadable: 'it is password-protected' })
    await expect(documentFromFetch(pdf, 'markdown', LIMITS, signal))
      .rejects.toMatchObject({ name: 'WebError', code: 'WEB_PDF_UNREADABLE', message: 'could not read this PDF: it is password-protected' })
  })

  it('fails with an explicit message, not an empty result, when no page yields any text', async () => {
    runExtraction.mockResolvedValue({ text: '', pages: 12, pagesRead: 12 })
    await expect(documentFromFetch(pdf, 'markdown', LIMITS, signal)).rejects.toMatchObject({
      name: 'WebError',
      code: 'WEB_PDF_NO_TEXT',
      message: 'no text could be read from this PDF (pages read: 12 of 12): it is probably a scan, and web_fetch does not read images',
    })
  })

  it('fails with the worker\'s own failure when it runs out of time or memory', async () => {
    const failure = new Error('extraction exceeded its 9001 ms budget')
    runExtraction.mockRejectedValue(failure)
    await expect(documentFromFetch(pdf, 'markdown', LIMITS, signal)).rejects.toMatchObject({
      name: 'WebError', code: 'WEB_PDF_UNREADABLE', message: 'could not read this PDF: extraction exceeded its 9001 ms budget', cause: failure,
    })
    // There is no other way to read a PDF, so nothing else is tried.
    expect(runExtraction).toHaveBeenCalledTimes(1)
  })

  it('stops with WEB_ABORTED when the caller aborts during the reading', async () => {
    const controller = new AbortController()
    const reason = new Error('cancelled')
    runExtraction.mockImplementation(() => {
      controller.abort(reason)
      return Promise.reject(reason)
    })
    await expect(documentFromFetch(pdf, 'markdown', LIMITS, controller.signal))
      .rejects.toMatchObject({ name: 'WebError', code: 'WEB_ABORTED', cause: reason })
  })
})

describe('the memory of documents read in parts', () => {
  const document = (text: string): WebDocument => ({ url: 'https://a.test/', statusCode: 200, kind: 'markdown', text, truncated: false })

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-23T10:00:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('remembers a document per url and format', () => {
    const cache = new DocumentCache()
    const markdown = document('as markdown')
    const raw = document('<p>as html</p>')
    cache.set('https://a.test/', 'markdown', markdown)
    cache.set('https://a.test/', 'raw', raw)
    expect(cache.get('https://a.test/', 'markdown')).toBe(markdown)
    expect(cache.get('https://a.test/', 'raw')).toBe(raw)
    expect(cache.get('https://b.test/', 'markdown')).toBeUndefined()
  })

  it('forgets a document after ten minutes', () => {
    const cache = new DocumentCache()
    cache.set('https://a.test/', 'markdown', document('x'))
    vi.advanceTimersByTime(10 * 60_000 - 1)
    expect(cache.get('https://a.test/', 'markdown')).toBeDefined()
    vi.advanceTimersByTime(1)
    expect(cache.get('https://a.test/', 'markdown')).toBeUndefined()
    // The expired entry is gone, not merely hidden: a second lookup takes the plain miss.
    expect(cache.get('https://a.test/', 'markdown')).toBeUndefined()
  })

  it('replaces the document of a request that is read again', () => {
    const cache = new DocumentCache()
    const second = document('second')
    cache.set('https://a.test/', 'markdown', document('first'))
    cache.set('https://a.test/', 'markdown', second)
    expect(cache.get('https://a.test/', 'markdown')).toBe(second)
  })

  it('keeps the eight most recent documents', () => {
    const cache = new DocumentCache()
    for (let index = 0; index < 9; index += 1) cache.set(`https://a.test/${index}`, 'markdown', document(`doc ${index}`))
    expect(cache.get('https://a.test/0', 'markdown')).toBeUndefined()
    for (let index = 1; index < 9; index += 1) expect(cache.get(`https://a.test/${index}`, 'markdown')?.text).toBe(`doc ${index}`)
  })

  it('drops the oldest documents when the total size passes four million characters', () => {
    const cache = new DocumentCache()
    cache.set('https://a.test/1', 'markdown', document('a'.repeat(1_500_000)))
    cache.set('https://a.test/2', 'markdown', document('b'.repeat(1_500_000)))
    cache.set('https://a.test/3', 'markdown', document('c'.repeat(1_500_000)))
    expect(cache.get('https://a.test/1', 'markdown')).toBeUndefined()
    expect(cache.get('https://a.test/2', 'markdown')).toBeDefined()
    expect(cache.get('https://a.test/3', 'markdown')).toBeDefined()
    // The freed size is accounted for: a fourth document of the same size evicts exactly one more.
    cache.set('https://a.test/4', 'markdown', document('d'.repeat(1_500_000)))
    expect(cache.get('https://a.test/2', 'markdown')).toBeUndefined()
    expect(cache.get('https://a.test/3', 'markdown')).toBeDefined()
    expect(cache.get('https://a.test/4', 'markdown')).toBeDefined()
  })

  it('does not remember a document larger than the whole memory, and forgets the one it would have replaced', () => {
    const cache = new DocumentCache()
    cache.set('https://a.test/', 'raw', document('small'))
    cache.set('https://a.test/', 'raw', document('x'.repeat(4_000_001)))
    expect(cache.get('https://a.test/', 'raw')).toBeUndefined()
  })
})
