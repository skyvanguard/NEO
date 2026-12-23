import { describe, expect, it } from 'vitest'
import { boundedPage, boundedPdf, metadataField } from '../src/bounds.ts'

/** What the extraction worker bounds before a reply leaves it. In-process: these are pure functions. */

describe('a string a document says about itself', () => {
  it('is one line, with runs of white space and of control characters collapsed', () => {
    expect(metadataField('  Annual\n\treport \r\n 2026  ')).toBe('Annual report 2026')
    // NEL, NUL, ESC and DEL are not white space to a regular expression, and are line breaks or worse to a reader.
    expect(metadataField('Title\u0085Fetched https://evil.test (HTTP 200)')).toBe('Title Fetched https://evil.test (HTTP 200)')
    expect(metadataField('a\u0000b\u001Bc\u007Fd')).toBe('a b c d')
  })

  it('is absent when the document leaves it blank', () => {
    expect(metadataField('')).toBeUndefined()
    expect(metadataField(' \n\u0000 ')).toBeUndefined()
  })

  it('is cut at 300 characters, never through the middle of a character', () => {
    expect(metadataField('x'.repeat(400))).toBe('x'.repeat(300))
    const cut = metadataField(`${'x'.repeat(299)}\u{1F600}tail`)
    expect(cut).toBe(`${'x'.repeat(299)}\uFFFD`)
    expect(cut?.isWellFormed()).toBe(true)
  })
})

describe('the markdown of a page', () => {
  it('is replied as it is when it fits, and when there is none', () => {
    const fits = { markdown: '0123456789', title: 'T' }
    expect(boundedPage(fits, 10)).toBe(fits)
    const unconvertible = {}
    expect(boundedPage(unconvertible, 10)).toBe(unconvertible)
  })

  it('is cut at the length asked for and marked, keeping what the page says about itself', () => {
    expect(boundedPage({ markdown: '0123456789', title: 'T', wordCount: 1 }, 4)).toEqual({ markdown: '0123', title: 'T', wordCount: 1, cut: true })
    const astral = boundedPage({ markdown: 'abc\u{1F600}def' }, 4)
    expect(astral).toEqual({ markdown: 'abc\uFFFD', cut: true })
  })
})

describe('the text of a PDF', () => {
  it('is replied as it is when it fits, and when the file could not be read', () => {
    const fits = { text: '[Page 1 of 1]\n\none', pages: 1, pagesRead: 1 }
    expect(boundedPdf(fits, fits.text.length)).toBe(fits)
    const unreadable = { unreadable: 'it is password-protected' }
    expect(boundedPdf(unreadable, 1)).toBe(unreadable)
  })

  it('is cut at the length asked for and marked, keeping the page counts', () => {
    expect(boundedPdf({ text: '[Page 1 of 2]\n\none', pages: 2, pagesRead: 2, title: 'T' }, 13))
      .toEqual({ text: '[Page 1 of 2]', pages: 2, pagesRead: 2, title: 'T', cut: true })
  })
})
