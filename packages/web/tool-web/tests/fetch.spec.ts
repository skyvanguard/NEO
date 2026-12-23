import { describe, expect, it } from 'vitest'
import {
  WEB_FETCH_DEFAULT_CHARS,
  WEB_FETCH_MAX_CHARS,
  fetchMetaFromResult,
  fetchMetaFromValue,
  formatFetchOutput,
  parseFetchArgs,
  partOfDocument,
  presentFetchCall,
  presentFetchResult,
} from '@neo/tool-web'
import type { WebDocument, WebFetchOutput } from '@neo/tool-web'
import type { ContentBlock } from '@neo/llm'
import type { JsonValue, ToolResult } from '@neo/tools'

const document = (text: string, extra: Partial<WebDocument> = {}): WebDocument => ({
  url: 'https://a.test/page', statusCode: 200, kind: 'markdown', text, truncated: false, ...extra,
})
const value = (extra: Partial<WebFetchOutput> = {}): WebFetchOutput => ({
  url: 'https://a.test/page', statusCode: 200, kind: 'markdown', content: 'body', start: 0, totalChars: 4, truncated: false, ...extra,
})
const toolResult = (meta: JsonValue | undefined, text = '', isError = false): ToolResult => ({
  content: [{ type: 'text', text } satisfies ContentBlock],
  isError,
  ...meta !== undefined ? { meta } : {},
})

describe('web_fetch arguments', () => {
  it('applies the defaults: the start of the page, as markdown, in the default part size', () => {
    expect(parseFetchArgs({ url: 'https://a.test' })).toEqual({ url: 'https://a.test', start: 0, format: 'markdown' })
  })

  it('carries start, max_chars and format through', () => {
    expect(parseFetchArgs({ url: 'https://a.test', start: 30_000, max_chars: 100_000, format: 'raw' }))
      .toEqual({ url: 'https://a.test', start: 30_000, maxChars: 100_000, format: 'raw' })
    expect(parseFetchArgs({ url: 'https://a.test', max_chars: 1 }).maxChars).toBe(1)
  })

  it('rejects a blank url, a negative start, and a max_chars outside 1 to 100000', () => {
    expect(() => parseFetchArgs({ url: ' ' })).toThrow('url must be a non-empty string')
    expect(() => parseFetchArgs({ url: 'https://a.test', start: -1 })).toThrow('start must be 0 or greater')
    expect(() => parseFetchArgs({ url: 'https://a.test', max_chars: 0 })).toThrow('max_chars must be between 1 and 100000')
    expect(() => parseFetchArgs({ url: 'https://a.test', max_chars: 100_001 })).toThrow('max_chars must be between 1 and 100000')
  })

  it('exposes the part sizes it enforces', () => {
    expect(WEB_FETCH_DEFAULT_CHARS).toBe(30_000)
    expect(WEB_FETCH_MAX_CHARS).toBe(100_000)
  })
})

describe('reading a document in parts', () => {
  it('returns a short document whole, with no next part', () => {
    expect(partOfDocument(document('short text', { title: 'T', author: 'A', published: '2024', site: 'S', wordCount: 2 }), 0)).toEqual({
      url: 'https://a.test/page', statusCode: 200, kind: 'markdown', title: 'T', author: 'A', published: '2024', site: 'S', wordCount: 2,
      content: 'short text', start: 0, totalChars: 10, truncated: false,
    })
  })

  it('returns the default part of a long document and says where the next one starts', () => {
    const part = partOfDocument(document('a'.repeat(70_000)), 0)
    expect(part.content).toHaveLength(30_000)
    expect(part).toMatchObject({ start: 0, totalChars: 70_000, next: 30_000 })
  })

  it('reads every character exactly once when each next is passed back as start', () => {
    const text = Array.from({ length: 9_000 }, (_, index) => `line ${index} — ñandú 東京 😀`).join('\n')
    const parts: string[] = []
    let start: number | undefined = 0
    while (start !== undefined) {
      const part: WebFetchOutput = partOfDocument(document(text), start)
      expect(part.start).toBe(start)
      parts.push(part.content)
      start = part.next
    }
    expect(parts.length).toBeGreaterThan(3)
    expect(parts.join('')).toBe(text)
    // No part ends or begins inside a surrogate pair.
    for (const part of parts) expect(part.isWellFormed()).toBe(true)
  })

  it('honors max_chars in characters, up to the end of the text', () => {
    expect(partOfDocument(document('0123456789'), 2, 5)).toMatchObject({ content: '23456', start: 2, next: 7, totalChars: 10 })
    expect(partOfDocument(document('0123456789'), 7, 5)).toMatchObject({ content: '789', start: 7, totalChars: 10 })
    expect(partOfDocument(document('0123456789'), 7, 5).next).toBeUndefined()
    expect(partOfDocument(document('東'.repeat(200_000)), 0, 100_000).content).toHaveLength(100_000)
  })

  it('bounds the default part in bytes, so text in any script stays under the spill threshold', () => {
    for (const character of ['a', 'ñ', '東', '😀']) {
      const part = partOfDocument(document(character.repeat(120_000)), 0)
      expect(Buffer.byteLength(part.content)).toBeLessThanOrEqual(43_000)
      expect(Buffer.byteLength(part.content)).toBeGreaterThan(29_000)
      expect(part.content.isWellFormed()).toBe(true)
    }
    // Mixed text converges too: mostly one-byte characters with a three-byte tail.
    const mixed = partOfDocument(document('a'.repeat(20_000) + '東'.repeat(60_000)), 0)
    expect(Buffer.byteLength(mixed.content)).toBeLessThanOrEqual(43_000)
  })

  it('keeps the whole default result under the spill threshold at its largest: longest URL, longest metadata, three-byte text', () => {
    const longest = '東'.repeat(300)
    const whole = document('東'.repeat(120_000), {
      url: `https://a.test/${'p'.repeat(2_033)}`, title: longest, author: longest, published: longest, site: longest, wordCount: 120_000, truncated: true,
    })
    expect(whole.url).toHaveLength(2_048)
    expect(Buffer.byteLength(formatFetchOutput(partOfDocument(whole, 0)))).toBeLessThan(50_000)
  })

  it('never splits a surrogate pair at either edge of a part', () => {
    const text = 'ab😀cd'
    // The part would end between the two halves: the pair is left whole for the next part.
    expect(partOfDocument(document(text), 0, 3)).toMatchObject({ content: 'ab', next: 2 })
    // The pair is all the part could hold: it is returned whole rather than as nothing.
    expect(partOfDocument(document(text), 2, 1)).toMatchObject({ content: '😀', start: 2, next: 4 })
    // A start inside the pair moves past it.
    expect(partOfDocument(document(text), 3, 10)).toMatchObject({ content: 'cd', start: 4 })
    // A pair that ends the text is not mistaken for a split one.
    expect(partOfDocument(document('ab😀'), 0, 4)).toMatchObject({ content: 'ab😀' })
    expect(partOfDocument(document('ab😀'), 0, 4).next).toBeUndefined()
  })

  it('accepts an empty document at start 0 and rejects a start past the end', () => {
    expect(partOfDocument(document(''), 0)).toMatchObject({ content: '', start: 0, totalChars: 0 })
    expect(() => partOfDocument(document('0123456789'), 10)).toThrow('start 10 is past the end of the text (10 characters)')
    expect(() => partOfDocument(document(''), 5)).toThrow('start 5 is past the end of the text (0 characters)')
  })

  it('carries the download truncation and the document kind through', () => {
    expect(partOfDocument(document('<p>x</p>', { kind: 'html', truncated: true, statusCode: 503 }), 0))
      .toMatchObject({ kind: 'html', truncated: true, statusCode: 503 })
    expect(partOfDocument(document('[Page 1 of 3]\n\none', { kind: 'pdf', pages: 3 }), 0)).toMatchObject({ kind: 'pdf', pages: 3 })
  })
})

describe('the text a direct call shows', () => {
  it('is the status header and the content for a short page returned whole', () => {
    expect(formatFetchOutput(value())).toBe('Fetched https://a.test/page (HTTP 200)\n\nbody')
  })

  it('shows the metadata the page states, the title on its own line', () => {
    expect(formatFetchOutput(value({ title: 'How tides work', author: 'Ada Marsh', published: '2024-03-09', site: 'Harbour Notes', wordCount: 312 })))
      .toBe('Fetched https://a.test/page (HTTP 200)\nTitle: How tides work\nAuthor: Ada Marsh · Published: 2024-03-09 · Site: Harbour Notes · Words: 312\n\nbody')
    expect(formatFetchOutput(value({ title: 'Only a title' }))).toBe('Fetched https://a.test/page (HTTP 200)\nTitle: Only a title\n\nbody')
    expect(formatFetchOutput(value({ site: 'Only a site' }))).toBe('Fetched https://a.test/page (HTTP 200)\nSite: Only a site\n\nbody')
  })

  it('names the start of the next part when more follows', () => {
    expect(formatFetchOutput(value({ content: 'x'.repeat(30_000), totalChars: 70_000, next: 30_000 }))).toContain(
      '\n\n(Characters 0-30000 of 70000. More follows: call web_fetch again with the same url and start=30000.)',
    )
    expect(formatFetchOutput(value({ content: 'x'.repeat(30_000), start: 30_000, totalChars: 70_000, next: 60_000 }))).toContain(
      '(Characters 30000-60000 of 70000. More follows: call web_fetch again with the same url and start=60000.)',
    )
  })

  it('says a later part is the last one', () => {
    expect(formatFetchOutput(value({ content: 'x'.repeat(10_000), start: 60_000, totalChars: 70_000 })))
      .toContain('\n\n(Characters 60000-70000 of 70000. This is the end of the text.)')
  })

  it('shows the page count of a PDF and says when only part of its text is returned', () => {
    const pdf = value({ kind: 'pdf', title: 'Paper', pages: 900, content: '[Page 1 of 900]\n\none', totalChars: 20 })
    expect(formatFetchOutput(pdf)).toBe('Fetched https://a.test/page (HTTP 200)\nTitle: Paper\nPages: 900\n\n[Page 1 of 900]\n\none')
    expect(formatFetchOutput({ ...pdf, truncated: true })).toBe(
      'Fetched https://a.test/page (HTTP 200)\nTitle: Paper\nPages: 900\n\n[Page 1 of 900]\n\none\n\n(Only part of the text of this PDF is returned, so it ends before the document does.)',
    )
  })

  it('says the page was cut at a size limit when the document is truncated', () => {
    expect(formatFetchOutput(value({ truncated: true })))
      .toBe('Fetched https://a.test/page (HTTP 200)\n\nbody\n\n(This page was cut at a size limit, so the text ends before the page does.)')
    expect(formatFetchOutput(value({ truncated: true, content: 'x'.repeat(10), totalChars: 20, next: 10 }))).toContain(
      'start=10.)\n(This page was cut at a size limit, so the text ends before the page does.)',
    )
  })

  it('explains HTML returned where markdown was asked for, and not where raw was', () => {
    const html = value({ kind: 'html', content: '<p>x</p>', totalChars: 8 })
    expect(formatFetchOutput(html)).toContain('\n\n(This page could not be converted to markdown; the text above is its HTML as received.)')
    expect(formatFetchOutput(html, 'markdown')).toContain('could not be converted')
    expect(formatFetchOutput(html, 'raw')).toBe('Fetched https://a.test/page (HTTP 200)\n\n<p>x</p>')
  })

  it('says what to do about a page with no readable text', () => {
    expect(formatFetchOutput(value({ content: '', totalChars: 0 }))).toBe(
      'Fetched https://a.test/page (HTTP 200)\n\n\n\n(No readable text was found in this page; it may be built by JavaScript. Call web_fetch again with format="raw" for its HTML as received.)',
    )
    expect(formatFetchOutput(value({ kind: 'text', content: '', totalChars: 0, statusCode: 204 }))).toBe('Fetched https://a.test/page (HTTP 204)\n\n\n\n(The response body is empty.)')
  })
})

describe('web_fetch presentation', () => {
  it('presents a pending fetch as a fetch-kind card titled by the url', () => {
    expect(presentFetchCall({ url: 'https://a.test' })).toEqual({ card: 'generic', title: 'https://a.test', kind: 'fetch', rawInput: 'https://a.test' })
  })

  it('marks the result partial when another part follows or the download was cut', () => {
    expect(fetchMetaFromValue(value({ statusCode: 404 }))).toEqual({ url: 'https://a.test/page', statusCode: 404, truncated: false })
    expect(fetchMetaFromValue(value({ next: 30_000 }))).toMatchObject({ truncated: true })
    expect(fetchMetaFromValue(value({ truncated: true }))).toMatchObject({ truncated: true })
  })

  it('presents a completed fetch as a web/fetch card carrying the summary, titled by the requested url', () => {
    expect(presentFetchResult({ url: 'https://a.test' }, toolResult(fetchMetaFromValue(value()), '# Title'))).toEqual({
      card: 'web', kind: 'fetch', title: 'https://a.test', url: 'https://a.test/page', statusCode: 200, truncated: false,
    })
  })

  it('falls back to the generic card on an error result', () => {
    expect(presentFetchResult({ url: 'https://a.test' }, toolResult(fetchMetaFromValue(value()), 'body', true))).toBeUndefined()
  })

  it('falls back to the generic card on absent or malformed meta', () => {
    expect(presentFetchResult({ url: 'https://a.test' }, toolResult(undefined))).toBeUndefined()
    expect(fetchMetaFromResult(undefined)).toBeUndefined()
    expect(fetchMetaFromResult(null)).toBeUndefined()
    expect(fetchMetaFromResult('nope')).toBeUndefined()
    expect(fetchMetaFromResult([])).toBeUndefined()
    expect(fetchMetaFromResult({})).toBeUndefined()
    expect(fetchMetaFromResult({ url: 1, statusCode: 200, truncated: false })).toBeUndefined()
    expect(fetchMetaFromResult({ url: 'u', statusCode: 'x', truncated: false })).toBeUndefined()
    expect(fetchMetaFromResult({ url: 'u', statusCode: 200, truncated: 'no' })).toBeUndefined()
  })
})
