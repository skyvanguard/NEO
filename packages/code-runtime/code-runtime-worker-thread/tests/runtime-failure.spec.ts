import { afterEach, describe, expect, it } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@neo/cordis'
import { WorkerThreadCodeRuntime } from '@neo/code-runtime-worker-thread'
import type { Config } from '@neo/code-runtime-worker-thread'
import type { CodeBindingNamespace, CodeJsonValue, CodeRunResult } from '@neo/code-runtime'
import { prepareException, runWorkerMain } from '../src/bootstrap.ts'
import type { BootstrapPort } from '../src/bootstrap.ts'
import type { ReplyMessage, WorkerToHost } from '../src/protocol.ts'
import { PROBE_BODY, describeRuntimeFailure, measureProgramFrames } from '../src/runtime-failure.ts'
import type { ProgramFrames } from '../src/runtime-failure.ts'
import { encodeWorkerJson } from '../src/worker-json.ts'

type Tools = Record<string, () => Promise<CodeJsonValue>>

const ERROR_CLASS = { name: 'ToolCallError', memberNameProperty: 'toolName' } as const

/** One namespace `tools` over the given functions, as Code Mode declares it. */
function bindingsOf(tools: Tools): CodeBindingNamespace[] {
  return [{ global: 'tools', functions: tools, errorClass: ERROR_CLASS }]
}

/** Run `program` on the path production takes: `runtime.run` over a real worker thread. */
async function runInWorker(program: string, tools: Tools = {}, config: Config = {}): Promise<CodeRunResult> {
  const ctx = new Context()
  await ctx.plugin(WorkerThreadCodeRuntime, config)
  return await (ctx.codeRuntime as WorkerThreadCodeRuntime).run({ program, bindings: bindingsOf(tools) })
}

/** The failure message `runtime.run` reports for `program`. */
async function failureInWorker(program: string, tools: Tools = {}): Promise<string | undefined> {
  return (await runInWorker(program, tools)).error?.message
}

/** The host's side of the port, in this process: answers each binding call from `tools`. */
class HostPort implements BootstrapPort {
  readonly sent: WorkerToHost[] = []
  private readonly emitter = new EventEmitter()
  private readonly tools: Tools

  constructor(tools: Tools) {
    this.tools = tools
  }

  postMessage(message: WorkerToHost): void {
    this.sent.push(message)
    if (message.type !== 'call') return
    const { id, name } = message
    void (async () => {
      let reply: ReplyMessage
      try {
        reply = { type: 'reply', id, ok: true, value: encodeWorkerJson(await this.tools[name]!()) }
      } catch (error: unknown) {
        reply = { type: 'reply', id, ok: false, message: (error as Error).message }
      }
      this.emitter.emit('message', reply)
    })()
  }

  on(event: 'message', listener: (message: ReplyMessage) => void): void {
    this.emitter.on(event, listener)
  }
}

/**
 * Run with V8's own stack formatter. The test runner installs one of its own
 * in this process, to map positions to sources, and it writes frames
 * differently (no `async`); a worker thread has V8's, and V8 formats a stack
 * when it is first read, which for a thrown error is inside the worker entry.
 */
async function withNativeStacks<T>(run: () => Promise<T>): Promise<T> {
  const holder = Error as { prepareStackTrace?: unknown }
  const formatter = holder.prepareStackTrace
  delete holder.prepareStackTrace
  try {
    return await run()
  } finally {
    holder.prepareStackTrace = formatter
  }
}

/** Run the worker's entry function in this process for a program without type syntax, which runs as written. */
async function runInProcess(program: string, tools: Tools = {}): Promise<WorkerToHost[]> {
  const port = new HostPort(tools)
  await withNativeStacks(async () => {
    await runWorkerMain(
      port,
      { code: program, program, namespaces: [{ global: 'tools', names: Object.keys(tools), errorClass: ERROR_CLASS }], maxOutputBytes: 65_536 },
      { stdout: { write: () => true }, stderr: { write: () => true } },
    )
  })
  return port.sent
}

/**
 * The failure message the worker's entry function posts for `program`, run in
 * this process: the same code the worker thread runs, where the coverage
 * provider can see it.
 */
async function failureInProcess(program: string, tools: Tools = {}): Promise<string | undefined> {
  return (await runInProcess(program, tools)).find(message => message.type === 'done')?.error?.message
}

/** Both paths: every expectation below holds on the one production takes and on the one coverage measures. */
const PATHS = [
  ['runtime.run over a real worker', failureInWorker],
  ['the worker entry in this process', failureInProcess],
] as const

const ok = async (): Promise<CodeJsonValue> => 'ok'
const refuse = (message: string) => async (): Promise<CodeJsonValue> => { throw new Error(message) }

/** A binding that answers its first call and rejects every later one. */
function refuseAfterFirst(message: string): () => Promise<CodeJsonValue> {
  let calls = 0
  return async () => {
    calls += 1
    if (calls > 1) throw new Error(message)
    return 'ok'
  }
}

describe.each(PATHS)('a program that throws while running — %s', (_path, failureOf) => {
  it('reports the program line the error comes from, with its text and a caret under the expression', async () => {
    expect((await failureOf('const a = 1\nconst b = 2\nthrow new Error("boom")'))?.split('\n')).toEqual([
      'Error: boom',
      'at line 3 of the program:',
      '3 | throw new Error("boom")',
      '  |       ^',
      '    at <anonymous> (line 3:7)',
    ])
    expect((await failureOf('const cfg = undefined\nreturn cfg.x'))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of undefined (reading 'x')",
      'at line 2 of the program:',
      '2 | return cfg.x',
      '  |            ^',
      '    at <anonymous> (line 2:12)',
    ])
  })

  it('keeps the first line exactly as V8 wrote it', async () => {
    const message = await failureOf('const total = 1\nreturn total + count')
    expect(message?.split('\n')[0]).toBe('ReferenceError: count is not defined')
    expect(message?.split('\n').slice(1)).toEqual([
      'at line 2 of the program:',
      '2 | return total + count',
      '  |                ^',
      '    at <anonymous> (line 2:16)',
    ])
  })

  it('reports a throw on the first line, where nothing precedes the program on its line', async () => {
    expect((await failureOf('null.x'))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of null (reading 'x')",
      'at line 1 of the program:',
      '1 | null.x',
      '  |      ^',
      '    at <anonymous> (line 1:6)',
    ])
  })

  it('lists the frames inside the program for a throw in a function the program defines', async () => {
    const program = [
      'function check(row) {',
      '  if (!row.ok) throw new Error("bad row")',
      '}',
      'const rows = [{ ok: true }, { ok: false }]',
      'rows.forEach(row => check(row))',
    ].join('\n')
    // `Array.forEach`, between the two frames on line 5, is not a frame of the program.
    expect((await failureOf(program))?.split('\n')).toEqual([
      'Error: bad row',
      'at line 2 of the program:',
      '2 |   if (!row.ok) throw new Error("bad row")',
      '  |                      ^',
      '    at check (line 2:22)',
      '    at <anonymous> (line 5:21)',
      '    at <anonymous> (line 5:6)',
    ])
  })

  it('names methods and constructors as V8 does', async () => {
    const program = [
      'class Report {',
      '  constructor(rows) { if (!rows) throw new TypeError("no rows") }',
      '  static from(rows) { return new Report(rows) }',
      '}',
      'Report.from(undefined)',
    ].join('\n')
    expect((await failureOf(program))?.split('\n').slice(4)).toEqual([
      '    at new Report (line 2:40)',
      '    at Report.from (line 3:30)',
      '    at <anonymous> (line 5:8)',
    ])
  })

  it('reports a throw after awaits, through the async functions that were waiting', async () => {
    const afterAwaits = 'await null\nawait new Promise(resolve => setTimeout(resolve, 5))\nconst o = {}\no.missing.call()'
    expect((await failureOf(afterAwaits))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of undefined (reading 'call')",
      'at line 4 of the program:',
      '4 | o.missing.call()',
      '  |           ^',
      '    at <anonymous> (line 4:11)',
    ])
    const nested = [
      'async function load(path) {',
      '  await null',
      '  throw new RangeError("no " + path)',
      '}',
      'async function all() {',
      '  return await load("a.txt")',
      '}',
      'await all()',
    ].join('\n')
    expect((await failureOf(nested))?.split('\n')).toEqual([
      'RangeError: no a.txt',
      'at line 3 of the program:',
      '3 |   throw new RangeError("no " + path)',
      '  |         ^',
      '    at load (line 3:9)',
      '    at async all (line 6:10)',
      '    at async <anonymous> (line 8:1)',
    ])
  })

  it('says which call failed when the host rejects one of two calls to the same binding', async () => {
    // The name of the binding tells the two calls apart no more than the rejection's own stack does: only the line can.
    const program = "const a = await tools.read({ path: 'a.txt' })\nconst b = await tools.read({ path: 'b.txt' })\nreturn [a, b]"
    expect((await failureOf(program, { read: refuseAfterFirst('File not found: b.txt') }))?.split('\n')).toEqual([
      'ToolCallError: File not found: b.txt',
      'at line 2 of the program, in its call to tools.read:',
      "2 | const b = await tools.read({ path: 'b.txt' })",
      '  |                       ^',
      '    at <anonymous> (line 2:23)',
    ])
  })

  it('points at the failed call when two share a line', async () => {
    const program = 'const [a, b] = await Promise.all([tools.first({}), tools.second({})])\nreturn [a, b]'
    expect((await failureOf(program, { first: ok, second: refuse('denied') }))?.split('\n')).toEqual([
      'ToolCallError: denied',
      'at line 1 of the program, in its call to tools.second:',
      '1 | const [a, b] = await Promise.all([tools.first({}), tools.second({})])',
      '  |                                                          ^',
      '    at <anonymous> (line 1:58)',
    ])
  })

  it('reports where a rejected call was made, not where its promise was awaited', async () => {
    const program = [
      'const read = async (path) => {',
      '  return await tools.read({ path })',
      '}',
      "const pending = read('a.txt')",
      'await null',
      'await pending',
    ].join('\n')
    expect((await failureOf(program, { read: refuse('multi-line\nreason') }))?.split('\n')).toEqual([
      'ToolCallError: multi-line',
      'reason',
      'at line 2 of the program, in its call to tools.read:',
      '2 |   return await tools.read({ path })',
      '  |                      ^',
      '    at read (line 2:22)',
      '    at <anonymous> (line 4:17)',
    ])
  })

  it('locates a call the worker rejects itself, before it reaches the host', async () => {
    const program = 'const a = await tools.first({})\nconst b = await tools.first(() => 1)'
    expect((await failureOf(program, { first: ok }))?.split('\n')).toEqual([
      'ToolCallError: binding arguments must be lossless JSON',
      'at line 2 of the program, in its call to tools.first:',
      '2 | const b = await tools.first(() => 1)',
      '  |                       ^',
      '    at <anonymous> (line 2:23)',
    ])
  })

  it('says the error comes from inside a call when a built-in the line calls threw', async () => {
    expect((await failureOf('const text = "foo"\nconst data = JSON.parse(text)'))?.split('\n')).toEqual([
      'SyntaxError: Unexpected token \'o\', "foo" is not valid JSON',
      'at line 2 of the program, inside a call made there:',
      '2 | const data = JSON.parse(text)',
      '  |                   ^',
      '    at <anonymous> (line 2:19)',
    ])
  })

  it('says what was awaited, and nothing of a call made there, when the innermost frame is a function that was waiting', async () => {
    // Each promise is made on line 1 and awaited on line 2. V8 lists line 2, where the program waited; line 2 made no call.
    const created = "const pending = Promise.resolve().then(new Function('null.x'))\nawait pending"
    expect((await failureOf(created))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of null (reading 'x')",
      'at line 2 of the program, inside what was awaited there:',
      '2 | await pending',
      '  | ^',
      '    at eval (eval at <anonymous> (the program), <anonymous>:3:6)',
      '    at async <anonymous> (line 2:1)',
    ])
    const call = 'const pending = Promise.resolve({}).then(tools.second)\nawait pending'
    expect((await failureOf(call, { second: refuse('denied') }))?.split('\n')).toEqual([
      'ToolCallError: denied',
      'at line 2 of the program, in a call to tools.second awaited there:',
      '2 | await pending',
      '  | ^',
      '    at async <anonymous> (line 2:1)',
    ])
  })

  it('gives code the program created with eval or new Function no program line, and keeps V8\'s position in it', async () => {
    // The created code throws on ITS line 4; the program has no line 4. V8's position in the created source is kept as
    // V8 wrote it, and only the worker's address of the program is replaced by words.
    expect((await failureOf('const a = 1\neval("\\n\\n\\nnull.x")'))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of null (reading 'x')",
      'at line 2 of the program, inside a call made there:',
      '2 | eval("\\n\\n\\nnull.x")',
      '  | ^',
      '    at eval (eval at <anonymous> (the program), <anonymous>:4:6)',
      '    at <anonymous> (line 2:1)',
    ])
    // V8 counts the lines of a function it builds from the head it writes itself, two lines above the body.
    expect((await failureOf('const f = new Function("a", "\\n\\nreturn a.b.c")\nconst y = 2\nf({})'))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of undefined (reading 'c')",
      'at line 3 of the program, inside a call made there:',
      '3 | f({})',
      '  | ^',
      '    at eval (eval at <anonymous> (the program), <anonymous>:5:12)',
      '    at <anonymous> (line 3:1)',
    ])
  })

  it('lists created code among the frames of the program, wherever it stands', async () => {
    const inFunction = "function build(source) {\n  return eval(source)\n}\nbuild('null.x')"
    expect((await failureOf(inFunction))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of null (reading 'x')",
      'at line 2 of the program, inside a call made there:',
      '2 |   return eval(source)',
      '  |          ^',
      '    at eval (eval at build (the program), <anonymous>:1:6)',
      '    at build (line 2:10)',
      '    at <anonymous> (line 4:1)',
    ])
    // Created code that calls back into the program: the throw is on a line of the program, and is reported there.
    const calledBack = "const use = (row) => row.a.b\nconst f = new Function('use', 'return use({})')\nf(use)"
    expect((await failureOf(calledBack))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of undefined (reading 'b')",
      'at line 1 of the program:',
      '1 | const use = (row) => row.a.b',
      '  |                            ^',
      '    at use (line 1:28)',
      '    at eval (eval at <anonymous> (the program), <anonymous>:3:8)',
      '    at <anonymous> (line 3:1)',
    ])
  })

  it('calls a function without a name <anonymous>, behind whatever V8 prints before a name', async () => {
    // V8 names such a function `eval`, after the script the program is: `Array.eval`, `new eval`, `Timeout.eval`.
    expect((await failureOf("JSON.parse('[1]', () => null.x)"))?.split('\n').slice(1)).toEqual([
      'at line 1 of the program:',
      "1 | JSON.parse('[1]', () => null.x)",
      '  |                              ^',
      '    at Array.<anonymous> (line 1:30)',
      '    at <anonymous> (line 1:6)',
    ])
    expect((await failureOf('new (function () { null.x })()'))?.split('\n').slice(4)).toEqual([
      '    at new <anonymous> (line 1:25)',
      '    at <anonymous> (line 1:1)',
    ])
    const timer = 'await new Promise((resolve, reject) => setTimeout(() => { try { null.x } catch (e) { reject(e) } }, 1))'
    expect((await failureOf(timer))?.split('\n').slice(4)).toEqual(['    at Timeout.<anonymous> [as _onTimeout] (line 1:70)'])
  })

  it('adds nothing when created code throws with no frame of the program on the stack', async () => {
    const program = [
      "const body = 'try { null.x } catch (error) { reject(error) }'",
      "await new Promise((resolve, reject) => { setTimeout(new Function('reject', body).bind(null, reject), 1) })",
    ].join('\n')
    const message = await failureOf(program)
    // V8's stack as it is: the created code's own position, which is not a position in the program.
    expect(message?.split('\n')[0]).toBe("TypeError: Cannot read properties of null (reading 'x')")
    expect(message?.split('\n')[1]).toMatch(/^ {4}at eval \(eval at <anonymous> \(eval at compileProgram \(.+\), <anonymous>:3:12\)$/)
    expect(message).not.toContain('of the program')
  })

  it('reports non-Error throws as they are: they carry no stack', async () => {
    expect(await failureOf("throw 'x'")).toBe('x')
    expect(await failureOf('throw { a: 1 }')).toBe('[object Object]')
    expect(await failureOf('throw null')).toBe('null')
    expect(await failureOf('throw undefined')).toBe('undefined')
  })

  it('adds nothing to an error whose stack the program deleted or replaced', async () => {
    expect(await failureOf("const e = new Error('gone')\ndelete e.stack\nthrow e")).toBe('gone')
    expect(await failureOf("const e = new Error('mine')\ne.stack = 'my own account\\nof what happened'\nthrow e")).toBe('my own account\nof what happened')
    expect(await failureOf("const e = new Error('number')\ne.stack = 42\nthrow e")).toBe('42')
  })

  it('locates a rejected call whose own stack the program deleted or replaced: the place is the call\'s, kept apart', async () => {
    const tools = { fail: refuse('denied') }
    expect((await failureOf('try { await tools.fail({}) } catch (e) { delete e.stack; throw e }', tools))?.split('\n')).toEqual([
      'denied',
      'at line 1 of the program, in its call to tools.fail:',
      '1 | try { await tools.fail({}) } catch (e) { delete e.stack; throw e }',
      '  |                   ^',
      '    at <anonymous> (line 1:19)',
    ])
    const replaced = "try { await tools.fail({}) } catch (e) { e.stack = 'my own account: denied'; throw e }"
    expect((await failureOf(replaced, tools))?.split('\n').slice(0, 2)).toEqual([
      'my own account: denied',
      'at line 1 of the program, in its call to tools.fail:',
    ])
  })

  it('keeps V8\'s stack when the thrown error cannot be read without throwing', async () => {
    // The stack is written while the message can still be read; describing the error reads the message again.
    const program = "const e = new Error('boom')\nvoid e.stack\nObject.defineProperty(e, 'message', { get() { throw new Error('unreadable') } })\nthrow e"
    const message = await failureOf(program)
    expect(message).toMatch(/^Error: boom\n {4}at eval \(eval at compileProgram \(/)
    expect(message).not.toContain('of the program')
  })

  it('keeps lines of the message that look like frames, and finds the frames after it', async () => {
    const program = [
      'let inner',
      "try { null.x } catch (error) { inner = error.stack.split('\\n').slice(0, 2).join('\\n') }",
      "throw new Error('step failed: ' + inner)",
    ].join('\n')
    const lines = (await failureOf(program))?.split('\n')
    expect(lines?.[0]).toBe("Error: step failed: TypeError: Cannot read properties of null (reading 'x')")
    // The frame quoted in the message stays as V8 wrote it; the location is the outer error's.
    expect(lines?.[1]).toMatch(/^ {4}at eval \(eval at compileProgram \(.+, <anonymous>:\d+:12\)$/)
    expect(lines?.slice(2)).toEqual([
      'at line 3 of the program:',
      "3 | throw new Error('step failed: ' + inner)",
      '  |       ^',
      '    at <anonymous> (line 3:7)',
    ])
  })

  it('leaves a stack alone when the error\'s message is no longer the one V8 wrote into it, or is not text', async () => {
    // Where the error's own text ends is found by its message; without that, a line of it could be taken for a frame.
    for (const message of ["'second'", '42']) {
      const failure = await failureOf(`const e = new Error('first')\nvoid e.stack\ne.message = ${message}\nthrow e`)
      expect(failure).toMatch(/^Error: first\n {4}at eval \(eval at compileProgram \(/)
      expect(failure).not.toContain('of the program')
    }
  })

  it('leaves a stack alone when it holds more than the error\'s own text and frames', async () => {
    // Only frames are replaced, so a line that is not one would be lost with them.
    const appended = "const e = new Error('load failed')\ne.stack += '\\nwhile processing row 17'\nthrow e"
    const thrown = await failureOf(appended)
    expect(thrown).toMatch(/^Error: load failed\n {4}at eval \(eval at compileProgram \(/)
    expect(thrown?.split('\n').at(-1)).toBe('while processing row 17')
    expect(thrown).not.toContain('of the program')
    const rejection = "try { await tools.fail({}) } catch (e) { e.stack += '\\nwhile processing row 17'; throw e }"
    const rejected = await failureOf(rejection, { fail: refuse('denied') })
    expect(rejected).toMatch(/^ToolCallError: denied\n {4}at bindingFailure \(/)
    expect(rejected?.split('\n').at(-1)).toBe('while processing row 17')
    expect(rejected).not.toContain('of the program')
  })

  it('keeps text a program put before the error\'s own', async () => {
    const prepended = "const e = new Error('load failed')\ne.stack = 'Context: row 17\\n' + e.stack\nthrow e"
    expect((await failureOf(prepended))?.split('\n')).toEqual([
      'Context: row 17',
      'Error: load failed',
      'at line 1 of the program:',
      "1 | const e = new Error('load failed')",
      '  |           ^',
      '    at <anonymous> (line 1:11)',
    ])
  })

  it('counts line breaks as V8 does: CRLF as one, a lone CR, and the Unicode separators', async () => {
    expect((await failureOf('const a = 1\r\nconst b = 2\r\nnull.x\r\n'))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of null (reading 'x')",
      'at line 3 of the program:',
      '3 | null.x',
      '  |      ^',
      '    at <anonymous> (line 3:6)',
    ])
    expect((await failureOf('const a = 1\rconst b = 2\rnull.x'))?.split('\n').slice(1, 3)).toEqual(['at line 3 of the program:', '3 | null.x'])
    // U+2028 inside a string literal is legal and still ends a line for V8.
    expect((await failureOf("const s = 'a\u2028b'\nnull.x"))?.split('\n').slice(1, 3)).toEqual(['at line 3 of the program:', '3 | null.x'])
  })

  it('draws tabs to their stops and keeps the caret under the expression', async () => {
    expect((await failureOf('if (true) {\n\tconst o\t= {}\n\t\to.a.b\n}'))?.split('\n').slice(1, 4)).toEqual([
      'at line 3 of the program:',
      '3 |         o.a.b',
      '  |             ^',
    ])
  })

  it('draws no caret after characters that are not one column wide', async () => {
    expect((await failureOf("const s = '日本語'; null.x"))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of null (reading 'x')",
      'at line 1 of the program:',
      "1 | const s = '日本語'; null.x",
      '    at <anonymous> (line 1:23)',
    ])
  })

  it('windows a very long line around the expression and moves the caret with it', async () => {
    const program = `const s = '${'a'.repeat(400)}'; null.x; const t = '${'z'.repeat(300)}'`
    const lines = (await failureOf(program))?.split('\n')
    expect(lines).toHaveLength(5)
    expect(lines?.[1]).toBe('at line 1 of the program:')
    expect(lines?.[2]).toMatch(/^1 \| …a+'; null\.x; const t = 'z+…$/)
    // "1 | " and the leading ellipsis, then exactly the window and the trailing ellipsis.
    expect(lines?.[2]).toHaveLength(4 + 1 + 160 + 1)
    expect(lines?.[3]).toBe(`  | ${' '.repeat(1 + 110)}^`)
    expect(lines?.[2]?.slice(4 + 1 + 110)).toMatch(/^x; const t/)
    expect(lines?.[4]).toBe('    at <anonymous> (line 1:420)')
  })

  it('cuts a long line on one side only when the expression is near its start or its end', async () => {
    const atStart = (await failureOf(`null.x; const t = '${'z'.repeat(300)}'`))?.split('\n')
    expect(atStart?.[2]).toMatch(/^1 \| null\.x; const t = 'z+…$/)
    expect(atStart?.[3]).toBe('  |      ^')
    const atEnd = (await failureOf(`const s = '${'a'.repeat(400)}'; null.x`))?.split('\n')
    expect(atEnd?.[2]).toMatch(/^1 \| …a+'; null\.x$/)
    expect(atEnd?.[2]).toHaveLength(4 + 1 + 160)
    expect(atEnd?.[3]).toBe(`  | ${' '.repeat(1 + 160 - 1)}^`)
  })

  it('never leaves half of a surrogate pair at a cut', async () => {
    // 100 pairs are 200 units; the window's left edge, 160 units from the end of the line, falls inside one.
    const message = await failureOf(`const s = '${'😀'.repeat(100)}xy'; null.x`)
    expect(message?.isWellFormed()).toBe(true)
    expect(message?.split('\n')[2]).toMatch(/^1 \| …\ufffd(?:😀)+xy'; null\.x$/u)
  })
})

describe('a program that throws while running — only through runtime.run', () => {
  it('shows the line as the model wrote it, type syntax included', async () => {
    const program = [
      'interface Config { retries: { max: number } }',
      'const cfg = {} as Config',
      'const n: number = cfg.retries.max',
      'return n',
    ].join('\n')
    expect((await failureInWorker(program))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of undefined (reading 'max')",
      'at line 3 of the program:',
      '3 | const n: number = cfg.retries.max',
      '  |                               ^',
      '    at <anonymous> (line 3:31)',
    ])
  })

  it('keeps the column after type syntax that held characters beyond ASCII', async () => {
    // The erased type is replaced unit for unit, so the column V8 reports in the stripped line is the column in the
    // model's line. No caret is drawn: the characters before the column are not all one column wide.
    const program = "const cfg: Record<string, { x: number }> = {}\nconst n = (cfg as Record<'ñandú' | '日本', { x: number }>)['ñandú'].x"
    expect((await failureInWorker(program))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of undefined (reading 'x')",
      'at line 2 of the program:',
      "2 | const n = (cfg as Record<'ñandú' | '日本', { x: number }>)['ñandú'].x",
      '    at <anonymous> (line 2:67)',
    ])
  })

  it('lists the frames of a module the program imported, in V8\'s words, and none of Node\'s own', async () => {
    // Only a real worker imports a module: the test runner gives code compiled in this process no dynamic import.
    const directory = await mkdtemp(join(tmpdir(), 'neo-runtime-failure-'))
    try {
      const file = join(directory, 'lib.mjs')
      await writeFile(file, 'export function boom() {\n  const config = null\n  return config.deep\n}\n')
      const url = pathToFileURL(file).href
      // Where the module threw is in no line of the program: its frame is the only thing that says it.
      expect((await failureInWorker(`const lib = await import(${JSON.stringify(url)})\nlib.boom()`))?.split('\n')).toEqual([
        "TypeError: Cannot read properties of null (reading 'deep')",
        'at line 2 of the program, inside a call made there:',
        '2 | lib.boom()',
        '  |     ^',
        `    at Module.boom (${url}:3:17)`,
        '    at <anonymous> (line 2:5)',
      ])
      // Node's own frames say how a call ran, not where it failed, and are left out like the worker's.
      const missing = join(directory, 'missing.txt')
      const read = `const fs = await import('node:fs')\nfs.readFileSync(${JSON.stringify(missing)})`
      expect((await failureInWorker(read))?.split('\n')).toEqual([
        `Error: ENOENT: no such file or directory, open '${missing}'`,
        'at line 2 of the program, inside a call made there:',
        `2 | fs.readFileSync(${JSON.stringify(missing)})`,
        '  |    ^',
        '    at <anonymous> (line 2:4)',
      ])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('names the call for a namespace that declares no rejection class', async () => {
    const ctx = new Context()
    await ctx.plugin(WorkerThreadCodeRuntime, {})
    const result = await (ctx.codeRuntime as WorkerThreadCodeRuntime).run({
      program: 'const a = 1\nawait helpers.lookup({ a })',
      bindings: [{ global: 'helpers', functions: { lookup: async () => { throw new Error('no such key') } } }],
    })
    expect(result.error?.message.split('\n')).toEqual([
      'Error: no such key',
      'at line 2 of the program, in its call to helpers.lookup:',
      '2 | await helpers.lookup({ a })',
      '  |               ^',
      '    at <anonymous> (line 2:15)',
    ])
  })

  it('adds nothing for a program that names its own script', async () => {
    // A `sourceURL` comment renames the script the program is compiled as, so its frames no longer carry the measured name.
    const message = await failureInWorker('const a = 1\nnull.x\n//# sourceURL=mine.js')
    expect(message).toMatch(/^TypeError: Cannot read properties of null \(reading 'x'\)\n {4}at eval \(mine\.js:\d+:6\)\n/)
    expect(message).not.toContain('of the program')
  })

  it('measures the located message against the outer-output cap, to the byte', async () => {
    const program = "console.log('before')\nnull.x"
    const { logs, error } = await runInWorker(program)
    expect(logs).toEqual(['before'])
    expect(error?.message).toContain('at line 2 of the program:')
    const bytes = Buffer.byteLength(JSON.stringify(logs), 'utf8') + Buffer.byteLength(JSON.stringify(error?.message), 'utf8')
    expect(await runInWorker(program, {}, { maxOutputBytes: bytes })).toEqual({ logs, error })
    expect(await runInWorker(program, {}, { maxOutputBytes: bytes - 1 })).toEqual({
      logs,
      error: { kind: 'output-limit', message: `outer output exceeded ${bytes - 1} bytes` },
    })
  })
})

describe('the outer-output cap — only through runtime.run', () => {
  it('reports V8\'s stack as before where the located message does not fit and the stack does', async () => {
    // One frame is kept, so the stack is short; the line is long, so its excerpt and its caret are not. The program
    // logs the stack it then throws, which is how this test knows both texts.
    const program = [
      'Error.stackTraceLimit = 1',
      `const pad = '${'-'.repeat(300)}'; try { null.x } catch (error) { console.log(error.stack); throw error }`,
    ].join('\n')
    const roomy = await runInWorker(program)
    const stack = roomy.logs[0] ?? ''
    const located = roomy.error?.message ?? ''
    expect(stack).toMatch(/^TypeError: Cannot read properties of null \(reading 'x'\)\n {4}at eval \(eval at compileProgram \(.+\)$/)
    expect(located).toContain('at line 2 of the program:')
    // The premise: two rows of a 160-column window outweigh one frame, which holds the path of this checkout.
    expect(stack.length).toBeLessThan(located.length)
    const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8')
    expect(await runInWorker(program, {}, { maxOutputBytes: bytes(roomy.logs) + bytes(located) - 1 })).toEqual({
      logs: roomy.logs,
      error: { kind: 'exception', message: stack },
    })
    expect(await runInWorker(program, {}, { maxOutputBytes: bytes(roomy.logs) + bytes(stack) - 1 })).toEqual({
      logs: roomy.logs,
      error: { kind: 'output-limit', message: `outer output exceeded ${bytes(roomy.logs) + bytes(stack) - 1} bytes` },
    })
  })
})

describe('a hostile program — only through runtime.run, where its damage dies with the worker', () => {
  it('adds nothing when the program left no frames to read: Error.stackTraceLimit', async () => {
    expect(await failureInWorker('Error.stackTraceLimit = 0\nnull.x')).toBe("TypeError: Cannot read properties of null (reading 'x')")
    // Without a numeric limit V8 captures no stack at all, and the message is all there is.
    expect(await failureInWorker("Error.stackTraceLimit = 'junk'\nnull.x")).toBe("Cannot read properties of null (reading 'x')")
    expect(await failureInWorker('delete Error.stackTraceLimit\nnull.x')).toBe("Cannot read properties of null (reading 'x')")
    // The call's own stack is captured under the same limit: no frame, no place.
    expect(await failureInWorker('Error.stackTraceLimit = 0\nawait tools.fail({})', { fail: refuse('denied') })).toBe('ToolCallError: denied')
  })

  it('lists ten frames however many the program made V8 keep', async () => {
    const program = "Error.stackTraceLimit = Infinity\nfunction down(n) { if (n === 0) throw new Error('deep'); down(n - 1) }\ndown(5000)"
    const message = await failureInWorker(program)
    expect(message?.split('\n')).toEqual([
      'Error: deep',
      'at line 2 of the program:',
      "2 | function down(n) { if (n === 0) throw new Error('deep'); down(n - 1) }",
      '  |                                       ^',
      '    at down (line 2:39)',
      ...new Array<string>(9).fill('    at down (line 2:58)'),
      '    (more frames not shown)',
    ])
  })

  it('reads one frame when the program kept one', async () => {
    expect((await failureInWorker('Error.stackTraceLimit = 1\nconst f = () => null.x\nf()'))?.split('\n')).toEqual([
      "TypeError: Cannot read properties of null (reading 'x')",
      'at line 2 of the program:',
      '2 | const f = () => null.x',
      '  |                      ^',
      '    at f (line 2:22)',
    ])
  })

  it('adds nothing to a stack the program formats itself: Error.prepareStackTrace', async () => {
    const custom = "Error.prepareStackTrace = (error, sites) => 'custom: ' + error.message + ' / ' + sites.length\nnull.x"
    expect(await failureInWorker(custom)).toMatch(/^custom: Cannot read properties of null \(reading 'x'\) \/ \d+$/)
    // A formatter that returns the call sites makes `stack` an array: rendered as any other value, as before.
    const sites = await failureInWorker('Error.prepareStackTrace = (error, sites) => sites\nnull.x')
    expect(sites).toMatch(/^eval \(eval at compileProgram \(/)
    expect(sites).not.toContain('of the program')
  })

  it('survives a formatter that throws, for a thrown error and for a rejected call', async () => {
    const throwing = "Error.prepareStackTrace = () => { throw new Error('no trace for you') }\n"
    expect(await runInWorker(`${throwing}null.x`)).toEqual({ logs: [], error: { kind: 'exception', message: 'program threw an unrenderable value' } })
    // The rejection is built in the port's message handler: a formatter run there would take the worker down with it.
    expect(await runInWorker(`${throwing}await tools.fail({})`, { fail: refuse('denied') }))
      .toEqual({ logs: [], error: { kind: 'exception', message: 'program threw an unrenderable value' } })
    // The same when only the call's stack is unreadable: the rejection was read before the formatter was installed.
    const late = "let failure\ntry { await tools.fail({}) } catch (error) { failure = error }\nconst before = failure.stack.split('\\n')[0]\n"
      + `${throwing}console.log(before)\nthrow failure`
    const result = await runInWorker(late, { fail: refuse('denied') })
    expect(result.logs).toEqual(['ToolCallError: denied'])
    expect(result.error?.kind).toBe('exception')
    expect(result.error?.message).toMatch(/^ToolCallError: denied\n {4}at /)
    expect(result.error?.message).not.toContain('of the program')
  })

  it('keeps a formatter\'s oversized output behind the outer-output cap', async () => {
    const result = await runInWorker("Error.prepareStackTrace = () => 'x'.repeat(1_000_000)\nnull.x", {}, { maxOutputBytes: 256 })
    expect(result).toEqual({ logs: [], error: { kind: 'output-limit', message: 'outer output exceeded 256 bytes' } })
  })

  it('ends a formatter that never returns at the compute budget, like any other loop', async () => {
    const result = await runInWorker('Error.prepareStackTrace = () => { for (;;) {} }\nnull.x', {}, { computeMs: 300, maxWallMs: 30_000 })
    expect(result.error).toEqual({ kind: 'timeout', message: 'compute budget exhausted (300ms busy)' })
  }, 15_000)

  it('keeps V8\'s stack when the program replaced the built-ins the description is made with', async () => {
    const sabotage = [
      "String.prototype.split = () => { throw new Error('mutated') }",
      "String.prototype.indexOf = () => { throw new Error('mutated') }",
      'throw new Error("boom")',
    ].join('\n')
    const result = await runInWorker(sabotage)
    expect(result.error?.kind).toBe('exception')
    expect(result.error?.message).toMatch(/^Error: boom\n {4}at eval \(eval at compileProgram \(/)
    expect(result.error?.message).not.toContain('of the program')
  })

  it('locates a rejected call after the program replaced the built-ins a rejection is recorded with', async () => {
    const program = [
      "WeakMap.prototype.set = WeakMap.prototype.get = Reflect.apply = () => { throw new Error('mutated') }",
      'globalThis.WeakMap = globalThis.Error = undefined',
      'await tools.fail({})',
    ].join('\n')
    expect((await failureInWorker(program, { fail: refuse('denied') }))?.split('\n')).toEqual([
      'ToolCallError: denied',
      'at line 3 of the program, in its call to tools.fail:',
      '3 | await tools.fail({})',
      '  |             ^',
      '    at <anonymous> (line 3:13)',
    ])
  })

  it('reports a forged stack by what it says, on lines the program has', async () => {
    // A program can write any stack it likes; a position outside the program is still not shown.
    const forged = [
      "const e = new Error('forged')",
      "const real = e.stack.split('\\n')[1]",
      "e.stack = 'Error: forged\\n' + real.replace(/:\\d+:\\d+\\)$/, ':9999:1)')",
      'throw e',
    ].join('\n')
    const message = await failureInWorker(forged)
    expect(message).toMatch(/^Error: forged\n {4}at eval \(.+, <anonymous>:9999:1\)$/)
  })
})

describe('measureProgramFrames', () => {
  const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => () => Promise<unknown>

  /** Compile and run the probe behind `prefix`, as the worker does behind its own, and return the stack of what it threw. */
  async function probe(prefix: string): Promise<string> {
    return await withNativeStacks(async () => {
      const thrown: unknown = await new AsyncFunction('tools', 'console', `${prefix}${PROBE_BODY}`)().catch((error: unknown) => error)
      return String((thrown as Error).stack)
    })
  }

  it('counts the lines V8 and the prefix put before the body, whatever the prefix', async () => {
    const bare = measureProgramFrames(await probe(''))
    expect(bare?.anonymous).toBe('eval')
    expect(bare?.script).toMatch(/^eval at .+ \(.+\)$/)
    // The probe here is compiled by this file, as the worker's is by the worker's.
    expect(bare?.worker).toMatch(/runtime-failure\.spec\.ts$/)
    expect(bare?.script).toContain(` (${bare?.worker}:`)
    // One more line of prefix is one more line of offset: the count is read, not assumed.
    expect(measureProgramFrames(await probe("'use strict';\n"))?.lineOffset).toBe((bare?.lineOffset ?? Number.NaN) + 1)
    expect(measureProgramFrames(await probe('\n\n\n'))?.lineOffset).toBe((bare?.lineOffset ?? Number.NaN) + 3)
  })

  it('measures nothing from a stack that is not written as expected', () => {
    expect(measureProgramFrames('Error')).toBeUndefined()
    expect(measureProgramFrames('undefined')).toBeUndefined()
    expect(measureProgramFrames('Error\n    at file:///worker.js:3:10')).toBeUndefined()
    // A script that says nothing of where it was compiled names no file of the worker.
    expect(measureProgramFrames('Error\n    at eval (mine.js, <anonymous>:3:10)')).toBeUndefined()
  })
})

describe('describeRuntimeFailure — stacks V8 would not write', () => {
  const FRAMES: ProgramFrames = {
    script: 'eval at compileProgram (file:///worker.js:9:10)',
    worker: 'file:///worker.js',
    lineOffset: 3,
    anonymous: 'eval',
  }
  const PROGRAM = 'const a = 1\nconst b = a.c.d\nreturn b'
  const frame = (name: string, position: string): string => `    at ${name} (${FRAMES.script}, <anonymous>:${position})`
  const describeStack = (stack: string, program = PROGRAM): string | undefined =>
    describeRuntimeFailure({ stack, message: 'boom', call: undefined }, program, FRAMES)

  it('maps a frame by the measured offset', () => {
    expect(describeStack(`Error: boom\n${frame('eval', '5:15')}\n    at runWorkerMain (file:///worker.js:20:3)`)?.split('\n')).toEqual([
      'Error: boom',
      'at line 2 of the program:',
      '2 | const b = a.c.d',
      '  |               ^',
      '    at <anonymous> (line 2:15)',
    ])
  })

  it('takes no frame on trust whose position the program does not have', () => {
    for (const position of ['3:1', '7:1', '5:17x', '5:0', '5:99', '5', '1234567890:1']) {
      expect(describeStack(`Error: boom\n${frame('eval', position)}`)).toBeUndefined()
    }
    // One column past the end of the line is a position V8 uses.
    expect(describeStack(`Error: boom\n${frame('eval', '5:16')}`)).toContain('at line 2 of the program:')
  })

  it('reads the location at the end of the line, whatever the function is called', () => {
    const name = `Object.x (${FRAMES.script}, <anonymous>:4:1) y`
    expect(describeStack(`Error: boom\n${frame(name, '5:15')}`)?.split('\n').slice(1)).toEqual([
      'at line 2 of the program:',
      '2 | const b = a.c.d',
      '  |               ^',
      `    at ${name} (line 2:15)`,
    ])
  })

  it('takes a frame of code the program created for no frame of the program, whatever its position says', () => {
    // Line 5, column 15 is a position the program has; in created code it is a position of the created source.
    const created = `    at eval (eval at <anonymous> (${FRAMES.script}), <anonymous>:5:15)`
    expect(describeStack(`Error: boom\n${created}`)).toBeUndefined()
    expect(describeStack(`Error: boom\n${created}\n${frame('eval', '5:15')}`)?.split('\n')).toEqual([
      'Error: boom',
      'at line 2 of the program, inside a call made there:',
      '2 | const b = a.c.d',
      '  |               ^',
      '    at eval (eval at <anonymous> (the program), <anonymous>:5:15)',
      '    at <anonymous> (line 2:15)',
    ])
  })

  it('leaves a stack alone unless it is the error\'s own text followed by frames and nothing else', () => {
    const located = `Error: boom\n${frame('eval', '5:15')}`
    expect(describeStack(located)).toContain('at line 2 of the program:')
    // Lines before the frames are the error's own text and stay; a line after them would be lost with them.
    expect(describeStack(`Error: boom\n  [cause]: Error: disk full\n${frame('eval', '5:15')}`))
      .toMatch(/^Error: boom\n {2}\[cause\]: Error: disk full\nat line 2 of the program:\n/)
    expect(describeStack(`${located}\nwhile processing row 17`)).toBeUndefined()
    expect(describeStack(`${located}\n`)).toBeUndefined()
    // A message that is not in the stack, or is not text, marks no end of the error's own text.
    expect(describeRuntimeFailure({ stack: located, message: 'another', call: undefined }, PROGRAM, FRAMES)).toBeUndefined()
    expect(describeRuntimeFailure({ stack: located, message: undefined, call: undefined }, PROGRAM, FRAMES)).toBeUndefined()
    // A message cut down to its first line leaves the rest of the old one after it: a frame-like line, then text.
    const remote = 'ToolCallError: cmd failed:\n    at thing (x.js:1:1)\nexit code 2\n    at bindingFailure (file:///worker.js:2:2)'
    const site = `Error\n    at Object.value [as run] (file:///worker.js:4:4)\n${frame('eval', '5:15')}`
    expect(describeRuntimeFailure({ stack: remote, message: 'cmd failed:', call: { name: 'tools.run', stack: site } }, PROGRAM, FRAMES)).toBeUndefined()
    // The whole message still in place, its frame-like line is part of the error's own text.
    const whole = { stack: remote, message: 'cmd failed:\n    at thing (x.js:1:1)\nexit code 2', call: { name: 'tools.run', stack: site } }
    expect(describeRuntimeFailure(whole, PROGRAM, FRAMES)?.split('\n').slice(0, 4)).toEqual([
      'ToolCallError: cmd failed:',
      '    at thing (x.js:1:1)',
      'exit code 2',
      'at line 2 of the program, in its call to tools.run:',
    ])
  })

  it('lists a frame of another script in V8\'s words where it lies within the program\'s frames, and none of Node\'s or the worker\'s', () => {
    const stack = [
      'Error: boom',
      '    at parse (file:///repo/lib.mjs:3:9)',
      '    at file:///repo/lib.mjs:9:1',
      '    at async load (/repo/other.cjs:2:2)',
      '    at Array.map (<anonymous>)',
      '    at readFileSync (node:fs:441:20)',
      '    at node:internal/process/task_queues:95:5',
      '    at async node:internal/deep:1:1',
      '    at Object.log (file:///worker.js:7:7)',
      '    at async Promise.all (index 0)',
      frame('eval', '5:15'),
      // Past the outermost frame of the program, a frame is the worker's or Node's, whatever file it names.
      '    at later (file:///repo/lib.mjs:1:1)',
      '    at runWorkerMain (file:///worker.js:20:3)',
    ].join('\n')
    expect(describeStack(stack)?.split('\n')).toEqual([
      'Error: boom',
      'at line 2 of the program, inside a call made there:',
      '2 | const b = a.c.d',
      '  |               ^',
      '    at parse (file:///repo/lib.mjs:3:9)',
      '    at file:///repo/lib.mjs:9:1',
      '    at async load (/repo/other.cjs:2:2)',
      '    at <anonymous> (line 2:15)',
    ])
  })

  it('locates nothing by a message too long to search for, or one that begins far into the stack', () => {
    const describeMessage = (message: string): string | undefined =>
      describeRuntimeFailure({ stack: `Error: ${message}\n${frame('eval', '5:15')}`, message, call: undefined }, PROGRAM, FRAMES)
    expect(describeMessage('m'.repeat(65_536))).toContain('\nat line 2 of the program:\n')
    expect(describeMessage('m'.repeat(65_537))).toBeUndefined()
    // V8 writes the error's name before its message; a program may have put text of its own first, up to this much.
    const after = (length: number): string => `${'-'.repeat(length)}boom\n${frame('eval', '5:15')}`
    expect(describeStack(after(1_024))).toContain('\nat line 2 of the program:\n')
    expect(describeStack(after(1_025))).toBeUndefined()
  })

  it('says more frames exist when it stopped reading a long trace', () => {
    const filler = new Array<string>(1_000).fill('    at recurse (node:internal/deep:1:1)').join('\n')
    expect(describeStack(`Error: boom\n${frame('eval', '5:15')}\n${filler}`)?.split('\n').slice(4)).toEqual([
      '    at <anonymous> (line 2:15)',
      '    (more frames not shown)',
    ])
    // A frame of the program beyond what is read is not reported.
    expect(describeStack(`Error: boom\n${filler}\n${frame('eval', '5:15')}`)).toBeUndefined()
  })

  it('describes a rejected call from the stack of the call, and nothing when that stack is not text', () => {
    const failure = { stack: 'ToolCallError: denied\n    at bindingFailure (file:///worker.js:2:2)', message: 'denied' }
    const site = `Error\n    at Object.value [as read] (file:///worker.js:4:4)\n${frame('load', '5:15')}`
    expect(describeRuntimeFailure({ ...failure, call: { name: 'tools.read', stack: site } }, PROGRAM, FRAMES)?.split('\n')).toEqual([
      'ToolCallError: denied',
      'at line 2 of the program, in its call to tools.read:',
      '2 | const b = a.c.d',
      '  |               ^',
      '    at load (line 2:15)',
    ])
    expect(describeRuntimeFailure({ ...failure, call: { name: 'tools.read', stack: undefined } }, PROGRAM, FRAMES)).toBeUndefined()
    // A rejection whose own stack has no frame keeps all of its text as the first lines.
    expect(describeRuntimeFailure({ stack: 'ToolCallError: denied', message: 'denied', call: { name: 'tools.read', stack: site } }, PROGRAM, FRAMES))
      .toMatch(/^ToolCallError: denied\nat line 2 of the program, in its call to tools\.read:\n/)
  })

  it('makes well-formed text of what it adds', () => {
    const description = describeStack(`Error: boom\n${frame('Object.\ud800', '4:1')}`, "'\ud800'")
    expect(description?.split('\n').slice(1)).toEqual(['at line 1 of the program:', "1 | '\ufffd'", '  | ^', '    at Object.\ufffd (line 1:1)'])
  })
})

describe('prepareException', () => {
  const frames: ProgramFrames = {
    script: 'eval at compileProgram (file:///worker.js:9:10)',
    worker: 'file:///worker.js',
    lineOffset: 3,
    anonymous: 'eval',
  }
  const internal = new Array<string>(50).fill('    at internal (node:internal/long:1:1)').join('\n')

  it('reports V8\'s stack as it is without a program to locate it in', () => {
    const error = new Error('boom')
    error.stack = `Error: boom\n    at eval (${frames.script}, <anonymous>:4:7)`
    expect(prepareException(error, 1_000)).toEqual({ error: { kind: 'exception', message: error.stack } })
    expect(prepareException(error, 1_000, 1_000, { program: 'throw new Error("boom")', frames })).toEqual({
      error: { kind: 'exception', message: 'Error: boom\nat line 1 of the program:\n1 | throw new Error("boom")\n  |       ^\n    at <anonymous> (line 1:7)' },
    })
  })

  it('measures the located message, not the stack it replaces', () => {
    const error = new Error('boom')
    error.stack = `Error: boom\n    at eval (${frames.script}, <anonymous>:4:6)\n${internal}`
    const located = 'Error: boom\nat line 1 of the program:\n1 | null.x\n  |      ^\n    at <anonymous> (line 1:6)'
    const bytes = Buffer.byteLength(JSON.stringify(located), 'utf8')
    expect(prepareException(error, bytes, 64, { program: 'null.x', frames })).toEqual({ error: { kind: 'exception', message: located } })
    expect(prepareException(error, bytes - 1, 64, { program: 'null.x', frames })).toEqual({
      error: { kind: 'output-limit', message: 'outer output exceeded 64 bytes' },
    })
  })

  it('reports V8\'s stack as before where the located message does not fit and the stack does', () => {
    const error = new Error('boom')
    const stack = `Error: boom\n    at eval (${frames.script}, <anonymous>:4:6)`
    error.stack = stack
    const source = { program: `null.x // ${'-'.repeat(300)}`, frames }
    const located = prepareException(error, 10_000, 64, source).error?.message ?? ''
    expect(located).toContain('at line 1 of the program:')
    const bytes = (text: string): number => Buffer.byteLength(JSON.stringify(text), 'utf8')
    expect(bytes(stack)).toBeLessThan(bytes(located))
    expect(prepareException(error, bytes(located), 64, source)).toEqual({ error: { kind: 'exception', message: located } })
    expect(prepareException(error, bytes(located) - 1, 64, source)).toEqual({ error: { kind: 'exception', message: stack } })
    expect(prepareException(error, bytes(stack), 64, source)).toEqual({ error: { kind: 'exception', message: stack } })
    expect(prepareException(error, bytes(stack) - 1, 64, source)).toEqual({ error: { kind: 'output-limit', message: 'outer output exceeded 64 bytes' } })
  })
})

describe('runWorkerMain — when the probe cannot be measured', () => {
  const limit = Error.stackTraceLimit
  afterEach(() => { Error.stackTraceLimit = limit })

  it('reports a thrown error by V8\'s stack as it is', async () => {
    // With no frame on the probe's stack nothing is known about the program's frames, so nothing is said of them.
    Error.stackTraceLimit = 0
    const message = await failureInProcess('Error.stackTraceLimit = 10\nnull.x')
    expect(message).toMatch(/^TypeError: Cannot read properties of null \(reading 'x'\)\n {4}at eval \(eval at compileProgram \(/)
    expect(message).not.toContain('of the program')
  })
})
