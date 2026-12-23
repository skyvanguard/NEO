/**
 * The model-facing account of a program the type-strip step rejected: where
 * the parser stopped, in the program's own line numbers, with the text around
 * it. The parser's bare message ("Expected ',', got 'ident'") names neither,
 * and a model that cannot find the place re-emits the program blind.
 *
 * Node decorates a `stripTypeScriptTypes` error's `stack` with the parser's
 * location and snippet, and nothing else exposes them. That decoration belongs
 * to an experimental API, so only the reported line is trusted outright: the
 * excerpt is cut from the program itself, and the parser's row of carets is
 * used only when the line it was drawn under is the one found there.
 * @module
 */

import { stripTypeScriptTypes } from 'node:module'

/** Columns of program text one excerpt row carries; a longer line is cut to fit. */
const EXCERPT_COLUMNS = 160

/**
 * Columns kept before the marked position when the offending line is windowed.
 * Most of the window goes to what precedes the mark, because the parser gives
 * up after the mistake, not on it.
 */
const EXCERPT_LEAD_COLUMNS = 110

/** The parser's snippet renders a tab as spaces up to the next multiple of this many columns. */
const TAB_STOP = 4

/** Line terminators as the parser counts them for the line it reports: LF, CRLF as one, and a lone CR. */
const LINE_BREAK = /\r\n|\n|\r/

/**
 * The head of a decorated `stack`: `<file>:<line>` with an empty file name
 * (the source is in memory), then the snippet. When the rejected span sits on
 * one line the snippet is the line before, the offending line and a row of
 * carets under the span, captured here as groups 2 and 3; a span that crosses
 * lines, or one at the end of the source, has no caret row and matches the
 * location alone.
 */
const DECORATION = /^:(\d+)\n(?:[^\n]*\n([^\n]*)\n( *\^+)(?:\n|$))?/

/**
 * Text made only of characters the parser's snippet draws one column wide and
 * that are one UTF-16 unit long: printable ASCII, Latin letters and
 * punctuation, typographic punctuation, arrows and mathematical operators.
 * After such text a caret's column is also its index in the string; a wide,
 * combining or astral character before the caret breaks that.
 */
const SINGLE_COLUMN = /^[\x20-\x7e\xa0-\xac\xae-\u02ff\u2010-\u2027\u2030-\u205e\u2190-\u22ff]*$/

/**
 * Characters the parser's snippet draws two columns wide: East Asian wide and
 * fullwidth forms, and the emoji shown as pictures by default, except the
 * regional indicators flags are spelled with. With {@link ZERO_WIDTH}, an
 * estimate of the parser's width table. It aims the window of a long line,
 * where being a few columns off costs nothing, and never places a caret.
 */
const WIDE = new RegExp(
  String.raw`[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]`
  + String.raw`|(?![\u{1f1e6}-\u{1f1ff}])\p{Emoji_Presentation}`,
  'u',
)

/** Characters the parser's snippet gives no column: combining marks, format characters, the medial and final letters of Hangul. */
const ZERO_WIDTH = /[\u1160-\u11ff\p{Mn}\p{Me}\p{Cf}]/u

/** `Error.code` of syntax the parser understands and strip mode cannot erase. */
const UNSUPPORTED_SYNTAX = 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'

/** The lexer's message for a backslash where no escape sequence can start: in code, outside any literal. */
const ESCAPE_IN_CODE = 'Expected unicode escape'

/**
 * Parser messages that state what was found and not why: the ones a string
 * closed too early or a backslash in code produces. A message that names its
 * own cause ("Unterminated template", "Bad character escape sequence") is left
 * to speak for itself.
 */
const UNEXPLAINED = /^(?:Expected|Expression expected|Unexpected token|Unterminated string)/

const NOT_RUN = 'The program did not run. Fix this and send the whole program again.'

const HINT_STRING
  = ' If the text the parser stopped at was meant to be inside a string, that string ended earlier than intended: '
    + 'a \'...\' or "..." literal cannot contain a line break or its own quote character unescaped. '
    + 'Put multi-line text in a backtick template literal, escaping any backtick or ${ inside it.'

const HINT_BACKSLASH
  = ' A backslash is not valid here, outside a string, template or regular expression. Either the string it was meant '
    + 'to be in ended earlier than intended, at an unescaped quote or backtick, or the program was escaped twice: '
    + 'in that case write a plain quote where \\" appears and a real line break where \\n appears.'

const HINT_UNSUPPORTED
  = ' Only TypeScript that leaves nothing behind when its types are erased runs here: write this construct in plain JavaScript.'

/** The function wrapper a program is stripped in. */
export interface StripWrapper {
  /** Source placed before the program: the function's opening, ending in a line break. */
  readonly prefix: string
  /** Source placed after the program: a line break and the function's closing brace. */
  readonly suffix: string
}

/** The parser's row of carets under the offending line, and where its first caret falls in the line's text. */
interface Mark {
  carets: string
  /** Index in the line's text of the first marked character. */
  index: number
  /** Whether a caret's column is also its index: the text up to the mark is one column per UTF-16 unit. */
  exact: boolean
}

/** Render tabs the way the parser's snippet does, so a line can be compared with the one it printed. */
function expandTabs(text: string): string {
  return text.split('\t').reduce((out, piece) => `${out}${' '.repeat(TAB_STOP - out.length % TAB_STOP)}${piece}`)
}

/**
 * The index in `text` of the character the parser drew at display `column`:
 * exact where every character before it is one column wide and one unit long,
 * and as good as the width estimate otherwise.
 */
function indexAt(text: string, column: number): number {
  let index = 0
  let drawn = 0
  for (const character of text) {
    const width = ZERO_WIDTH.test(character) ? 0 : WIDE.test(character) ? 2 : 1
    if (drawn + width > column) break
    drawn += width
    index += character.length
  }
  return index
}

/** Locate the first caret of the parser's caret row in the line it was drawn under. */
function markOf(text: string, carets: string): Mark {
  const column = carets.indexOf('^')
  return { carets, index: indexAt(text, column), exact: SINGLE_COLUMN.test(text.slice(0, column + 1)) }
}

/** At most {@link EXCERPT_COLUMNS} columns of `text` starting at `from`, with `…` on each side that was cut. */
function windowOf(text: string, from: number): string {
  const to = from + EXCERPT_COLUMNS
  // A cut can split a surrogate pair; the lone half would not survive as text.
  return `${from > 0 ? '…' : ''}${text.slice(from, to)}${to < text.length ? '…' : ''}`.toWellFormed()
}

/**
 * The last {@link EXCERPT_COLUMNS} columns of a raw program line: the part
 * nearest whatever follows it. The line is cut before its tabs are expanded,
 * so a line of nothing but tabs costs no more than the columns shown.
 */
function tailOf(line: string): string {
  const tail = expandTabs(line.slice(-EXCERPT_COLUMNS))
  const from = Math.max(0, tail.length - EXCERPT_COLUMNS)
  return `${line.length > EXCERPT_COLUMNS || from > 0 ? '…' : ''}${tail.slice(from)}`.toWellFormed()
}

/** Both ends of a line whose rejected span has no known column: a cut from the middle is the least likely to hide it. */
function endsOf(text: string): string {
  const half = EXCERPT_COLUMNS / 2
  return (text.length <= EXCERPT_COLUMNS ? text : `${text.slice(0, half)}…${text.slice(-half)}`).toWellFormed()
}

/** One numbered excerpt row; `label` is empty for the row of carets. */
function row(label: string, width: number, content: string): string {
  return `${label.padStart(width)} | ${content}`
}

/**
 * The offending line with the line before it and, when the parser's carets
 * can be placed exactly, the row marking the rejected span.
 */
function excerpt(line: number, before: string | undefined, text: string, mark: Mark | undefined): string {
  const label = String(line)
  const rows = before === undefined ? [] : [row(String(line - 1), label.length, tailOf(before))]
  if (mark === undefined) return [...rows, row(label, label.length, endsOf(text))].join('\n')
  // A line that fits is shown whole, over the carets exactly as the parser drew them.
  if (text.length <= EXCERPT_COLUMNS) return [...rows, row(label, label.length, windowOf(text, 0)), row('', label.length, mark.carets)].join('\n')
  const from = Math.max(0, Math.min(mark.index - EXCERPT_LEAD_COLUMNS, text.length - EXCERPT_COLUMNS))
  const shown = [...rows, row(label, label.length, windowOf(text, from))]
  // A cut moves the carets by string index, which is their column only when the mark is exact.
  if (!mark.exact) return shown.join('\n')
  // One column more than the window: the parser marks the end of a line just past its last character.
  return [...shown, row('', label.length, `${from > 0 ? ' ' : ''}${mark.carets.slice(from, from + EXCERPT_COLUMNS + 1)}`)].join('\n')
}

/**
 * The advice for a located failure.
 * @param error - the parser's error.
 * @param marked - the character under the parser's first caret, when it drew any.
 */
function hintFor(error: Error, marked: string | undefined): string {
  if ('code' in error && error.code === UNSUPPORTED_SYNTAX) return HINT_UNSUPPORTED
  if (!UNEXPLAINED.test(error.message)) return ''
  // The lexer names a backslash in code outright. When the parser was asking for a particular token that
  // message is lost, and the parser's mark on a backslash says the same.
  return error.message === ESCAPE_IN_CODE || marked === '\\' ? HINT_BACKSLASH : HINT_STRING
}

/** Whether `source` survives the type-strip. */
function parses(source: string): boolean {
  try {
    stripTypeScriptTypes(source)
    return true
  } catch {
    return false
  }
}

/**
 * The failure when the parser reports a position after the program's last
 * text: the wrapper's closing brace, a character the program does not contain.
 * Either the program is unfinished and the brace arrived where more was
 * expected, or a `}` of the program's own closed the wrapper early and the
 * real one closes nothing. The two look alike in the decoration; only the
 * second parses once the program is given one more opening brace to close.
 * @param message - the parser's message.
 * @param body - the program without its trailing white space.
 * @param line - the number of the program's last line of text.
 * @param wrapper - the wrapper the program was stripped in.
 */
function describeUnbalancedEnd(message: string, body: string, line: number, wrapper: StripWrapper): string {
  if (parses(`${wrapper.prefix}{${body}${wrapper.suffix}`)) {
    return `The program has a closing } too many: one of its } closes nothing the program opened (parser: ${message}).\n`
      + 'The program did not run. Remove that } or restore the { it was meant to close, and send the whole program again.'
  }
  const last = body.slice(Math.max(body.lastIndexOf('\n'), body.lastIndexOf('\r')) + 1)
  return `The program ends too early: something it opens is never closed, or its last statement is unfinished (parser: ${message}). `
    + `It stops on line ${line}:\n${row(String(line), 0, tailOf(last))}\n`
    + 'The program did not run. It is executed exactly as sent and nothing is appended to it: finish the last statement and close '
    + 'every call, bracket, quote or backtick still open. Then send the whole program again.'
}

/**
 * Describe a type-strip failure to the model that wrote the program.
 * @param error - the value `stripTypeScriptTypes` threw for the wrapped program.
 * @param program - the program as the model sent it, without the wrapper.
 * @param wrapper - the wrapper the program was stripped in, whose leading lines the reported line includes.
 * @returns the parser's message with the program line it refers to, an excerpt and what to do about it;
 *   the bare message when the error carries no location.
 */
export function describeStripFailure(error: unknown, program: string, wrapper: StripWrapper): string {
  if (!(error instanceof Error)) return String(error)
  const decoration = DECORATION.exec(error.stack ?? '')
  if (decoration === null) return `${error.message}\n${NOT_RUN}`
  // The wrapper's own first line always parses, so the reported line is never before the program.
  const line = Number(decoration[1]) - (wrapper.prefix.split('\n').length - 1)
  // Trailing blank lines hold nothing the parser can stop at, and a final CR would merge with the wrapper's own line break.
  const body = program.trimEnd()
  const last = body.split(LINE_BREAK).length
  // The lines keep their trailing spaces: the parser prints them, and its carets are matched against what it printed.
  const lines = program.split(LINE_BREAK)
  const source = line > last ? undefined : lines[line - 1]
  if (source === undefined) return describeUnbalancedEnd(error.message, body, last, wrapper)
  const text = expandTabs(source)
  const carets = decoration[2] === text ? decoration[3] : undefined
  const mark = carets === undefined ? undefined : markOf(text, carets)
  const hint = hintFor(error, mark === undefined ? undefined : text[mark.index])
  return `${error.message} (line ${line} of the program)\n${excerpt(line, lines[line - 2], text, mark)}\n${NOT_RUN}${hint}`
}
