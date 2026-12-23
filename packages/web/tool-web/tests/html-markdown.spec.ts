import { describe, expect, it, vi } from 'vitest'
import TurndownService from 'turndown'
import { exceedsConversionDepth, pageToMarkdown } from '../src/html-markdown.ts'

describe('whole-page HTML to markdown', () => {
  it('converts entities, links, lists, tables and nesting, and drops script/style/noscript', () => {
    expect(pageToMarkdown('<style>.x{}</style><script>bad()</script><noscript>ns</noscript><p>Tom &amp; Jerry &copy; R&eacute;sum&eacute;</p><a href="https://a.test">link</a>'))
      .toBe('Tom & Jerry © Résumé\n\n[link](https://a.test)')
    expect(pageToMarkdown('<h2>Heading</h2><ul><li>one</li><li>two</li></ul>'))
      .toBe('## Heading\n\n-   one\n-   two')
    expect(pageToMarkdown('<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>'))
      .toBe('| A   | B   |\n| --- | --- |\n| 1   | 2   |')
    expect(pageToMarkdown('<table><thead><tr><th align="left">L</th><th align="right">R</th><th style="text-align:center">C</th></tr></thead><tbody><tr><td>1</td><td>2</td><td>3</td></tr></tbody></table>'))
      .toBe('| L   | R   | C   |\n| :--- | ---: | :---: |\n| 1   | 2   | 3   |')
    expect(pageToMarkdown('<p><strong>bold <em>italic</em></strong></p><blockquote><p>quoted</p></blockquote>'))
      .toBe('**bold _italic_**\n\n> quoted')
  })

  it('does not expand numeric colspan attributes into unbounded output', () => {
    const table = '<table><thead><tr><th colspan="1000000">A</th></tr></thead><tbody><tr><td>B</td></tr></tbody></table>'
    expect(pageToMarkdown(table)).toBe('| A   |\n| --- |\n| B   |')
  })

  it('reads unterminated and oddly terminated markup the way a browser does', () => {
    expect(pageToMarkdown('plain text')).toBe('plain text')
    expect(pageToMarkdown('<p>x</p><!-- unfinished')).toBe('x')
    expect(pageToMarkdown('<script>unclosed')).toBe('')
    expect(pageToMarkdown('<script>closed by slash</script/>')).toBe('')
    expect(pageToMarkdown('<script>closed at end</script')).toBe('')
  })

  it('reports a page turndown rejects as unconvertible instead of throwing', () => {
    const spy = vi.spyOn(TurndownService.prototype, 'turndown').mockImplementation(() => {
      throw new RangeError('Maximum call stack size exceeded')
    })
    try {
      expect(pageToMarkdown('<p>x</p>')).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('nesting-depth guard', () => {
  it('flags deep nesting fast, without reading the whole document', () => {
    const depth = 20_000
    const started = Date.now()
    expect(exceedsConversionDepth('<div>'.repeat(depth) + 'x' + '</div>'.repeat(depth))).toBe(true)
    // A page at the download cap made of nothing but opening tags stops at element 513.
    expect(exceedsConversionDepth('<div>'.repeat(1_000_000))).toBe(true)
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('counts the nesting a closing tag inside a comment does not undo', () => {
    expect(exceedsConversionDepth('<div><!-- </div> --></span>'.repeat(600) + 'x')).toBe(true)
    expect(exceedsConversionDepth('<div><!-->'.repeat(600) + 'x')).toBe(true)
    expect(exceedsConversionDepth('<b>'.repeat(600) + 'x')).toBe(true)
  })

  it('accepts ordinary closed, void, self-closing, quoted and raw-text markup of any length', () => {
    const paragraphs = '<p title=\'>\'>x<br   ><img src="x"><input/></p>'.repeat(600)
    const script = `<script>const invalid = '</scriptx>'; const template = '${'<div>'.repeat(600)}'</script >`
    expect(exceedsConversionDepth(`<!doctype html><?pi><1bad>${paragraphs}${script}`)).toBe(false)
    expect(exceedsConversionDepth('<div>'.repeat(512) + 'x')).toBe(false)
    expect(exceedsConversionDepth('')).toBe(false)
  })

  it('does not count elements HTML closes implicitly', () => {
    expect(exceedsConversionDepth('<p>para'.repeat(5_000))).toBe(false)
    expect(exceedsConversionDepth(`<ul>${'<li>item'.repeat(5_000)}</ul>`)).toBe(false)
    expect(exceedsConversionDepth(`<table>${'<tr><td>a<td>b'.repeat(3_000)}</table>`)).toBe(false)
  })

  it('is not thrown off by a character whose lower-case form is longer', () => {
    // U+0130 lower-cases to two code units. A scan that indexes a lower-cased copy with offsets
    // from the original misreads every tag name after it and reports any long page as too deep.
    const page = `<p>İstanbul</p>${'<div><span>x</span></div>'.repeat(2_000)}`
    expect(exceedsConversionDepth(page)).toBe(false)
  })

  it('scans malformed unterminated tags in bounded time', () => {
    const malformed = '<a'.repeat(100_000)
    const started = Date.now()
    expect(exceedsConversionDepth(malformed)).toBe(false)
    expect(typeof pageToMarkdown(malformed)).toBe('string')
    expect(Date.now() - started).toBeLessThan(2_000)
  })
})
