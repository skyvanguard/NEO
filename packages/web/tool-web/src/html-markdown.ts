/**
 * Whole-page HTML→markdown conversion and the nesting guard in front of it. Runs inside the
 * extraction worker (see worker.ts), never on the host thread. Erasable-only TypeScript with
 * relative `.ts` imports, because the unbuilt worker loads this file through Node's type stripping.
 * @module @neo/tool-web/html-markdown
 */

import { Parser } from 'htmlparser2'
import TurndownService from 'turndown'
import { gfm } from '@joplin/turndown-plugin-gfm'

/**
 * The shared HTML→markdown converter: turndown over its bundled domino DOM,
 * with GitHub-flavored tables/strikethrough (`@joplin/turndown-plugin-gfm`).
 * The style options are fixed model-facing presentation (matching the repo's
 * markdown conventions), not deployment tunables. `remove` drops non-content
 * elements wholesale — turndown's default keeps their text. The instance is
 * stateless across `turndown()` calls and safe to share.
 */
const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
})
turndown.use(gfm)
turndown.remove(['script', 'style', 'noscript'])

/** Render one GFM table cell without interpreting HTML span counts. */
function renderTableCell(content: string, index: number): string {
  const prefix = index === 0 ? '| ' : ' '
  const escaped = content.trim().replace(/\n\r/g, '<br>').replace(/\n/g, '<br>').replace(/\|+/g, '\\|').padEnd(3, ' ')
  return `${prefix}${escaped} |`
}

/** Whether a row is the table's Markdown heading row. */
function isTableHeadingRow(row: HTMLTableRowElement): boolean {
  const cells = Array.from(row.cells)
  const section = row.parentElement as HTMLTableSectionElement
  const table = section.parentElement as HTMLTableElement
  return (section.nodeName === 'THEAD' || table.rows[0] === row)
    && cells.every(cell => cell.nodeName === 'TH')
}

/** Map an HTML table-cell alignment to the GFM separator marker. */
function tableBorder(cell: HTMLTableCellElement): string {
  const alignment = (cell.getAttribute('align') || cell.style.textAlign || '').toLowerCase()
  if (alignment === 'left') return ':---'
  if (alignment === 'right') return '---:'
  if (alignment === 'center') return ':---:'
  return '---'
}

turndown.addRule('tableCellWithoutSpanExpansion', {
  filter: ['th', 'td'],
  replacement(content, node) {
    const cell = node as HTMLTableCellElement
    const row = cell.parentNode as HTMLTableRowElement
    // GFM cannot represent spanning cells. Ignoring colspan keeps conversion
    // work and output proportional to the source instead of the numeric attribute.
    return renderTableCell(content, Array.prototype.indexOf.call(row.childNodes, cell))
  },
})
turndown.addRule('tableRowWithoutSpanExpansion', {
  filter: 'tr',
  replacement(content, node) {
    const row = node as HTMLTableRowElement
    const border = isTableHeadingRow(row)
      ? Array.from(row.cells, (cell, index) => renderTableCell(tableBorder(cell), index)).join('')
      : ''
    return `\n${content}${border.length > 0 ? `\n${border}` : ''}`
  },
})

/**
 * Nesting-depth ceiling above which HTML skips conversion and passes through
 * raw. Deep nesting makes a DOM tree (and any recursive walk over it)
 * superlinear — measured on turndown's domino: depth 512 ≈ 0.15s, 2,000 ≈ 2s,
 * 20,000 ≈ 5s — and recursion that deep overflows the stack. The worker's time
 * budget would end such a conversion anyway; this guard ends it before it
 * starts, so a hostile page costs one tokenizing pass instead of the whole
 * budget. Real pages nest a few dozen levels (a 2 MB Wikipedia article: 28);
 * 512 is far above content and far below weaponizable. A robustness invariant,
 * not a tunable.
 */
const MAX_CONVERSION_DEPTH = 512

/**
 * Whether a document nests elements more deeply than {@link MAX_CONVERSION_DEPTH}.
 * One streaming pass of an HTML tokenizer that builds no tree and stops at the
 * first element past the ceiling, so its cost is linear in what it reads and
 * its memory is the open-element stack. The tokenizer applies HTML's own rules:
 * void elements and implied end tags (`<p>`, `<li>`, `<td>`) do not deepen the
 * stack, and markup inside comments, `<script>` and `<style>` is not markup.
 *
 * @param html - the decoded HTML body.
 * @returns whether the body crosses the ceiling.
 */
export function exceedsConversionDepth(html: string): boolean {
  let depth = 0
  let tooDeep = false
  const parser = new Parser({
    onopentag() {
      depth += 1
      if (depth > MAX_CONVERSION_DEPTH) {
        tooDeep = true
        // Stops the tokenizer after this token; the rest of the input is never read.
        parser.pause()
      }
    },
    onclosetag() {
      depth -= 1
    },
  })
  parser.write(html)
  return tooDeep
}

/**
 * Convert a whole HTML document to markdown, with no main-content selection.
 *
 * @param html - the decoded HTML body; the caller has already checked
 *   {@link exceedsConversionDepth}.
 * @returns the markdown, or `undefined` when turndown rejects the markup: its
 *   DOM walk recurses per element, so malformed markup the lexical guard cannot
 *   model can still throw `RangeError`.
 */
export function pageToMarkdown(html: string): string | undefined {
  try {
    return turndown.turndown(html)
  } catch {
    return undefined
  }
}
