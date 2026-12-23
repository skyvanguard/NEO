/**
 * The model-facing account of a program that threw while running: the line of
 * the program the error comes from, in the program's own numbering, with that
 * line's text and the frames that lie inside the program.
 *
 * V8's stack for such an error numbers lines within the function the worker
 * compiled, which begins some lines before the program, and lists the
 * worker's own frames after the program's. Neither the number of those lines
 * nor the text that marks a frame as the program's is assumed here: both are
 * read from the stack of a probe the worker compiles exactly as it compiles
 * the program ({@link measureProgramFrames}). A frame is taken as the
 * program's only when it carries that mark and a position the program has;
 * code the program itself created with `eval` or `new Function` has frames of
 * its own, marked differently, which are listed in V8's words and never given
 * a program line. A frame of a module the program imported is listed in V8's
 * words as well: it is the only thing that says where in that module the
 * error was thrown. Frames of the worker and of Node are not listed.
 *
 * Only frames are replaced. A stack whose own text cannot be told from its
 * frames, or that holds anything else after that text, is left as it is.
 *
 * Part of the worker's source closure: erasable TypeScript, relative imports.
 * @module
 */

import { SINGLE_COLUMN, excerptRow, expandTabs, windowOf, windowStart } from './excerpt.ts'

/** How V8's default stack format begins every frame line. */
const FRAME_INDENT = '    at '

/** What V8 prints before the name of a function it resumed after an `await`. */
const ASYNC = 'async '

/** How a frame's location ends before its line number when its script has no name of its own, as compiled source has none. */
const UNNAMED_SCRIPT = ', <anonymous>:'

/** What V8 prints after a function's name when the function was called under another: `Timeout.eval [as _onTimeout]`. */
const ALIAS = ' [as '

/** What stands for the worker's own address of the program in a frame of code the program created. */
const THE_PROGRAM = '(the program)'

/**
 * The body of the probe: one line that throws. It reads a property of `null`
 * so that V8 itself creates the error: the body names no global, and a
 * program's globals, which are the compiled function's parameters, can shadow
 * any name, `Error` included.
 */
export const PROBE_BODY = 'null.probe'

/**
 * The probe's frame: a function name, then a location made of the place the
 * probe was compiled at (`eval at <function> (<file>:<line>:<column>)`) and
 * the unnamed script's line, captured, and column. Nine digits keep the line
 * an exact number.
 */
const PROBE_FRAME = /^ {4}at \S+ \(eval at \S+ \(.+:\d+:\d+\), <anonymous>:(\d{1,9}):\d+\)$/

/** How the place a script was compiled at ends: the line and column in the file that compiled it. */
const COMPILED_AT = /:\d+:\d+\)$/

/**
 * How a frame ends when its location is a position in a script: line and
 * column, and the parenthesis that closes a location after a name.
 */
const SCRIPT_POSITION = /:\d+:\d+\)?$/

/** A frame whose location is one of Node's own scripts, with a function's name before it or without one. */
const NODE_FRAME = /(?:^ {4}at (?:async )?| \()node:[^\s()]*:\d+:\d+\)?$/

/** What follows the program's mark in a frame: line and column, the column counted from 1, and the parenthesis that closes the location. */
const POSITION = /^(\d{1,9}):([1-9]\d{0,8})\)$/

/** Line terminators as V8 counts them for the line a frame reports: the four of ECMAScript, CRLF as one. */
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/

/** What follows an error's own text in a stack V8 wrote: frames, one to a line, and nothing else. */
const FRAMES_ONLY = /^(?:\n {4}at [^\n]*)*$/

/**
 * The longest message an error is located with. The message is searched for
 * in the stack, and the search costs its length at each position tried; a
 * longer one keeps the stack V8 wrote.
 */
const MESSAGE_READ = 65_536

/**
 * Characters of a stack within which the error's message has to begin. V8
 * writes the error's name and `: ` before it, and a program may have put a
 * line of its own first; bounding the positions tried bounds the search.
 */
const MESSAGE_BEGINS_WITHIN = 1_024

/**
 * Characters of a stack's frames that are read. V8's default of ten frames
 * takes about 2,000; a program can raise `Error.stackTraceLimit` without
 * bound, and the innermost frames, the ones that matter, come first.
 */
const TRACE_SCANNED = 32_768

/** Frames listed: as many as V8 keeps by default, so the list is cut short only for a program that raised that limit. */
const FRAMES_LISTED = 10

/** The line that stands for frames that are not listed. */
const FRAMES_LEFT_OUT = '    (more frames not shown)'

/** How V8 writes a frame of the compiled program, measured from the probe's stack. */
export interface ProgramFrames {
  /**
   * How V8 names the compiled program as a script: the text of a frame's
   * location up to `, <anonymous>:line:column`. It holds the worker's own
   * address, the place where the program was compiled.
   */
  readonly script: string
  /**
   * The file that compiled the program, as V8 names it in a frame: the
   * worker's own. A frame of that file is the worker's, a binding the program
   * called or the console it wrote to, and is never listed.
   */
  readonly worker: string
  /** Lines the compiled function has before the program's first. */
  readonly lineOffset: number
  /** The name V8 gives a function of the program that has none: the program's own body and its anonymous callbacks. */
  readonly anonymous: string
}

/** A thrown error as the worker read it. */
export interface RuntimeFailure {
  /** The error's `stack`: its own text, then V8's frames. */
  readonly stack: string
  /**
   * The error's `message`, of whatever type the error holds by now. The frames
   * are looked for after it, so that lines of a message that look like frames
   * stay part of the message.
   */
  readonly message: unknown
  /** The binding call this error rejects, when it is one. */
  readonly call: BindingCallTrace | undefined
}

/**
 * A rejected binding call. Its rejection is created when the host answers,
 * inside the port's message handler, so the rejection's own stack holds no
 * frame of the program; the stack captured when the program made the call
 * does.
 */
interface BindingCallTrace {
  /** The call as the program writes it: `<global>.<member>`. */
  readonly name: string
  /** The `stack` of an error created inside the call, of whatever type it has by now. */
  readonly stack: unknown
}

/** One frame of the program, in the program's own numbering. */
interface Frame {
  /** The function's name as V8 printed it, with `async ` before it when V8 put it there. */
  name: string
  /** The program line, counted from 1. */
  line: number
  /** The position in that line, counted from 1 in UTF-16 units. */
  column: number
  /** The text of that line. */
  source: string
}

/**
 * Read from the probe's stack how V8 writes a frame of the compiled program.
 * The probe throws on the first line of its body, so the line V8 reports for
 * it, less one, is the number of lines the compiled function puts before a
 * body: V8's own header for an `AsyncFunction` and the prefix the worker adds,
 * however many lines either takes. The frame's location, up to that line
 * number, is the name every frame of the program carries for its script,
 * because the program is compiled by the same expression as the probe. That
 * name holds the file the expression is in, which is the worker's.
 * @param stack - the `stack` of the error the probe threw.
 * @returns the measurement; `undefined` when the stack's first frame is not written as V8 is known to write it.
 */
export function measureProgramFrames(stack: string): ProgramFrames | undefined {
  const frame = stack.split('\n')[1] ?? ''
  const position = PROBE_FRAME.exec(frame)
  if (position === null) return undefined
  const open = frame.indexOf(' (')
  const script = frame.slice(open + 2, frame.lastIndexOf(UNNAMED_SCRIPT))
  return {
    script,
    worker: script.slice(script.indexOf(' (') + 2).replace(COMPILED_AT, ''),
    lineOffset: Number(position[1]) - 1,
    anonymous: frame.slice(FRAME_INDENT.length, open),
  }
}

/**
 * The frame one line of a stack describes, when it lies in the program. A
 * position the program does not have, a line past its end or a column past the
 * end of the line, is not taken on trust: such a line is no frame of the
 * program.
 */
function programFrame(text: string, lines: readonly string[], frames: ProgramFrames): Frame | undefined {
  const mark = ` (${frames.script}${UNNAMED_SCRIPT}`
  // The location ends the line, so the last mark is the real one even if a function's name contains the same text.
  const at = text.lastIndexOf(mark)
  if (!text.startsWith(FRAME_INDENT) || at === -1) return undefined
  const position = POSITION.exec(text.slice(at + mark.length))
  if (position === null) return undefined
  const line = Number(position[1]) - frames.lineOffset
  const column = Number(position[2])
  const source = lines[line - 1]
  if (source === undefined || column > source.length + 1) return undefined
  return { name: text.slice(FRAME_INDENT.length, at), line, column, source }
}

/**
 * A frame of code the program created with `eval` or `new Function`, as it
 * is listed: V8's own line, with the worker's address of the program replaced
 * by words. V8 marks such a frame with the program's script as the creator of
 * its own, in parentheses. Its position counts the lines of the created
 * source, in V8's way, and is no position in the program, so it stays as V8
 * wrote it.
 */
function createdFrame(text: string, frames: ProgramFrames): string | undefined {
  const creator = `(${frames.script})`
  const at = text.indexOf(creator)
  if (!text.startsWith(FRAME_INDENT) || at === -1) return undefined
  return `${text.slice(0, at)}${THE_PROGRAM}${text.slice(at + creator.length)}`
}

/**
 * A frame of a module the program imported, as it is listed: V8's own line,
 * which names the module's file and the position in it. Any frame with a
 * position in a script counts, unless the script is one of Node's own or the
 * worker's file: the first say how Node ran a call, not where it failed, and
 * the second is the binding or the console the program called.
 */
function moduleFrame(text: string, frames: ProgramFrames): string | undefined {
  if (!text.startsWith(FRAME_INDENT) || !SCRIPT_POSITION.test(text)) return undefined
  return NODE_FRAME.test(text) || text.includes(`${frames.worker}:`) ? undefined : text
}

/**
 * A function's name as it is listed. V8 names a function of the program that
 * has no name after the program's script, `eval`, behind whatever it prints
 * before a name: `async `, `new `, the type the function was called on
 * (`Array.eval`). That name becomes `<anonymous>`, which is what V8 prints
 * for such a function in a script that has a name.
 */
function shownName(name: string, anonymous: string): string {
  const alias = name.indexOf(ALIAS)
  const own = alias === -1 ? name : name.slice(0, alias)
  const start = Math.max(own.lastIndexOf('.'), own.lastIndexOf(' ')) + 1
  return own.slice(start) === anonymous ? `${own.slice(0, start)}<anonymous>${name.slice(own.length)}` : name
}

/** A frame of the program as it is listed: the function's name and the program position. */
function listed(frame: Frame, frames: ProgramFrames): string {
  return `${FRAME_INDENT}${shownName(frame.name, frames.anonymous)} (line ${frame.line}:${frame.column})`
}

/** The frame's line of the program and, where a caret can be placed exactly, a caret under the frame's column. */
function excerptOf(frame: Frame): string {
  const label = String(frame.line)
  const text = expandTabs(frame.source)
  const index = expandTabs(frame.source.slice(0, frame.column - 1)).length
  const from = windowStart(text, index)
  const shown = excerptRow(label, label.length, windowOf(text, from))
  // The caret is placed by string index, which is a column only after text that is one column per UTF-16 unit.
  if (!SINGLE_COLUMN.test(text.slice(0, index + 1))) return shown
  // A window cut on the left starts with an ellipsis, one column the caret has to clear.
  return `${shown}\n${excerptRow('', label.length, `${' '.repeat(index - from + (from > 0 ? 1 : 0))}^`)}`
}

/**
 * What the innermost frame of the program has to do with the error, said after
 * its line number. A frame V8 marks `async` is a function that was waiting at
 * that line, not one that was running there: the promise it awaited may have
 * been made on any other line, so nothing is said of a call "made there".
 */
function relation(innermost: Frame, call: BindingCallTrace | undefined, called: boolean): string {
  const awaited = innermost.name.startsWith(ASYNC)
  if (call !== undefined) return awaited ? `, in a call to ${call.name} awaited there` : `, in its call to ${call.name}`
  if (awaited) return ', inside what was awaited there'
  return called ? ', inside a call made there' : ''
}

/**
 * Describe an error a program threw while running to the model that wrote the
 * program.
 * @param failure - the thrown error as the worker read it.
 * @param program - the program as the model sent it, whose lines are shown.
 * @param frames - how V8 writes a frame of the compiled program.
 * @returns the error's own text, unchanged from its first character, then the program line its innermost frame in the
 *   program is on, that line's text, and the frames inside the program, inside code the program created and inside
 *   modules the program imported, innermost first; `undefined` when no frame of the stack lies in the program, or when
 *   the stack is not an error's own text followed by frames alone, so that nothing is said about a place the stack does
 *   not support and nothing but frames is replaced.
 */
export function describeRuntimeFailure(failure: RuntimeFailure, program: string, frames: ProgramFrames): string | undefined {
  const { stack, message, call } = failure
  // V8 writes an error's message into its stack when the stack is first read. An error whose message was changed after
  // that, or is not text, has a stack in which the end of its own text cannot be found, and is left as it is.
  if (typeof message !== 'string' || message.length > MESSAGE_READ) return undefined
  const messageAt = stack.slice(0, MESSAGE_BEGINS_WITHIN + message.length).indexOf(message)
  if (messageAt === -1) return undefined
  const end = stack.indexOf(`\n${FRAME_INDENT}`, messageAt + message.length)
  const header = end === -1 ? stack : stack.slice(0, end)
  const own = stack.slice(header.length)
  const trace = call === undefined ? own : call.stack
  // What is not a frame would be lost with the frames: lines a program appended to the stack, say.
  if (!FRAMES_ONLY.test(own) || typeof trace !== 'string') return undefined
  const lines = program.split(LINE_BREAK)
  const texts = trace.slice(0, TRACE_SCANNED).split('\n')
  const read = texts.map(text => programFrame(text, lines, frames) ?? createdFrame(text, frames))
  const innermost = read.find((frame): frame is Frame => typeof frame === 'object')
  if (innermost === undefined) return undefined
  // Frames V8 lists before the program's first belong to something that line called: a built-in, or code the program created.
  const called = texts.slice(0, read.indexOf(innermost)).some(text => text.startsWith(FRAME_INDENT))
  // What V8 lists after the outermost frame of the program is the worker and Node running the program.
  const within = texts.slice(0, read.findLastIndex(frame => frame !== undefined) + 1)
  const kept = within.flatMap((text, index) => read[index] ?? moduleFrame(text, frames) ?? [])
  const leftOut = kept.length > FRAMES_LISTED || trace.length > TRACE_SCANNED ? [FRAMES_LEFT_OUT] : []
  const added = [
    `at line ${innermost.line} of the program${relation(innermost, call, called)}:`,
    excerptOf(innermost),
    ...kept.slice(0, FRAMES_LISTED).map(frame => typeof frame === 'string' ? frame : listed(frame, frames)),
    ...leftOut,
  ]
  // The error's own text is passed on as it is; what is added to it is made well-formed, whatever a name or a cut holds.
  return `${header}\n${added.join('\n').toWellFormed()}`
}
