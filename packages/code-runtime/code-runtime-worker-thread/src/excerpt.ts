/**
 * Rows of program text for a failure message, shared by the two failures that
 * show a program its own line: the host's account of a program that does not
 * parse (`syntax-failure.ts`) and the worker's account of one that threw while
 * running (`runtime-failure.ts`). Part of the worker's source closure: only
 * erasable TypeScript and no import.
 * @module
 */

/** Columns of program text one excerpt row carries; a longer line is cut to fit. */
export const EXCERPT_COLUMNS = 160

/**
 * Columns kept before the marked position when the offending line is windowed.
 * Most of the window goes to what precedes the mark: a parser gives up after
 * the mistake, not on it, and a statement that throws starts before the
 * expression that threw.
 */
const EXCERPT_LEAD_COLUMNS = 110

/** A tab is drawn as spaces up to the next multiple of this many columns, as the parser's own snippet draws it. */
const TAB_STOP = 4

/**
 * Text made only of characters that are drawn one column wide and are one
 * UTF-16 unit long: printable ASCII, Latin letters and punctuation,
 * typographic punctuation, arrows and mathematical operators. After such text
 * a column is also an index in the string; a wide, combining or astral
 * character before it breaks that.
 */
export const SINGLE_COLUMN = /^[\x20-\x7e\xa0-\xac\xae-\u02ff\u2010-\u2027\u2030-\u205e\u2190-\u22ff]*$/

/**
 * Replace each tab with spaces up to its tab stop. The result for the start
 * of a line is the start of the result for the whole line, so an index in the
 * line can be carried over by expanding what precedes it.
 * @param text - one line of program text.
 * @returns the line as an excerpt row draws it.
 */
export function expandTabs(text: string): string {
  return text.split('\t').reduce((out, piece) => `${out}${' '.repeat(TAB_STOP - out.length % TAB_STOP)}${piece}`)
}

/**
 * Where the window on a line starts so that a marked position stays in view.
 * @param text - the line, tabs expanded.
 * @param index - the marked position in `text`.
 * @returns 0 for a line that fits in one row, otherwise the index of the first character shown.
 */
export function windowStart(text: string, index: number): number {
  return Math.max(0, Math.min(index - EXCERPT_LEAD_COLUMNS, text.length - EXCERPT_COLUMNS))
}

/**
 * Cut one row's worth of a line.
 * @param text - the line, tabs expanded.
 * @param from - index of the first character shown.
 * @returns at most {@link EXCERPT_COLUMNS} columns of `text`, with `…` on each side that was cut.
 */
export function windowOf(text: string, from: number): string {
  const to = from + EXCERPT_COLUMNS
  // A cut can split a surrogate pair; the lone half would not survive as text.
  return `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`.toWellFormed()
}

/**
 * One excerpt row: a right-aligned label, a bar, the content.
 * @param label - the line number, or an empty string for a row of carets.
 * @param width - columns the label is padded to, so the bars of adjacent rows line up.
 * @param content - what the row shows.
 * @returns the row, without a line break.
 */
export function excerptRow(label: string, width: number, content: string): string {
  return `${label.padStart(width)} | ${content}`
}
