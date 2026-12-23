/**
 * The text a failed `run_code` call returns to the model, produced by the real
 * worker-thread runtime: the program is type-stripped, runs in a worker, and
 * V8 words the failure. `code-mode.spec.ts` scripts its runtime, so it cannot
 * show what a deployed program's failure reads like.
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@neo/cordis'
import { CallId } from '@neo/llm'
import SystemPrompt from '@neo/system-prompt'
import { WorkerThreadCodeRuntime } from '@neo/code-runtime-worker-thread'
import ToolRuntime, { RUN_CODE_NAME, defineTool } from '@neo/tools'

const testToolSignal = new AbortController().signal

/** The sentence under test, verbatim: it is model-visible text. */
const FRESH_SCOPE_NOTE
  = 'Each run_code program starts with a fresh scope: nothing declared in an earlier program exists here. '
    + 'Declare or compute the value in this program; keep in a file any value a later program must read.'

/** Code Mode over the real runtime, with one tool that answers and one that fails. */
async function setup(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, { mode: 'code' })
  await ctx.plugin(WorkerThreadCodeRuntime, {})
  ctx.tools.register(defineTool({
    name: 'echo',
    description: 'Echo a value.',
    parameters: { value: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: args => Promise.resolve(`echo:${args.value}`),
  }))
  ctx.tools.register(defineTool({
    name: 'fail',
    description: 'Fail with the given message.',
    parameters: { message: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: args => Promise.reject(new Error(args.message)),
  }))
  return ctx
}

/** Run one program through the registry pipeline, as the agent loop does, and return what the model reads. */
async function runCode(ctx: Context, code: string): Promise<{ isError: boolean; text: string }> {
  const result = await ctx.tools.execute({
    signal: testToolSignal,
    callId: CallId('call-1'),
    name: RUN_CODE_NAME,
    arguments: { code, description: 'Run the test program' },
  })
  return { isError: result.isError, text: (result.content[0] as { text: string }).text }
}

describe('a run_code failure for an undeclared name', () => {
  it('tells a program that reads a const an earlier program declared that each program has its own scope', async () => {
    const ctx = await setup()
    const first = await runCode(ctx, 'const r = await tools.echo({ value: "hi" })\nconsole.log(r)')
    expect(first).toEqual({ isError: false, text: 'echo:hi' })

    const second = 'console.log("before")\nconsole.log(r)'
    const failed = await runCode(ctx, second)

    // Everything after the first line of the runtime's message (where the
    // program failed) is the runtime's to word, so the expected text takes it
    // from the runtime. The sentence follows the whole message.
    const own = await ctx.codeRuntime.run({ program: second, bindings: [] })
    const [firstLine, ...place] = (own.error?.message ?? '').split('\n')
    expect(firstLine).toBe('ReferenceError: r is not defined')
    expect(place).toContain('at line 2 of the program:')
    expect(failed).toEqual({
      isError: true,
      text: [
        'Error: code run failed (exception): ReferenceError: r is not defined',
        ...place,
        FRESH_SCOPE_NOTE,
        'Captured output:',
        'before',
      ].join('\n'),
    })
  })

  it('ends the failure with the sentence when the runtime message is one line and nothing was printed', async () => {
    const ctx = await setup()
    const failed = await runCode(ctx, 'throw "ReferenceError: r is not defined"')
    expect(failed).toEqual({
      isError: true,
      text: `Error: code run failed (exception): ReferenceError: r is not defined\n${FRESH_SCOPE_NOTE}`,
    })
  })

  it('says the same for a name this runtime does not provide, without claiming it was declared before', async () => {
    const ctx = await setup()
    const failed = await runCode(ctx, 'const fs = require("node:fs")')
    const lines = failed.text.split('\n')
    expect(lines[0]).toBe('Error: code run failed (exception): ReferenceError: require is not defined')
    expect(lines.at(-1)).toBe(FRESH_SCOPE_NOTE)
  })
})

describe('a run_code failure with any other cause', () => {
  /** Each program fails for a reason a fresh scope does not explain; the first line is what V8 or the bridge wrote. */
  const others: { name: string; program: string; firstLine: string }[] = [
    {
      name: 'a TypeError',
      program: 'const o = undefined\no.x',
      firstLine: "Error: code run failed (exception): TypeError: Cannot read properties of undefined (reading 'x')",
    },
    {
      name: 'a name read before its declaration in the same program',
      program: 'console.log(x)\nconst x = 1',
      firstLine: "Error: code run failed (exception): ReferenceError: Cannot access 'x' before initialization",
    },
    {
      name: 'a failed tool call whose own message has that wording',
      program: 'await tools.fail({ message: "ReferenceError: r is not defined" })',
      firstLine: 'Error: code run failed (exception): ToolCallError: ReferenceError: r is not defined',
    },
    {
      name: 'a message that has that wording after its first line',
      program: 'throw new TypeError("bad input\\nReferenceError: r is not defined")',
      firstLine: 'Error: code run failed (exception): TypeError: bad input',
    },
    {
      name: 'a ReferenceError whose subject is not one identifier',
      program: 'throw new ReferenceError("r.stdout is not defined")',
      firstLine: 'Error: code run failed (exception): ReferenceError: r.stdout is not defined',
    },
    {
      name: 'a name longer than any written by hand, which is not read',
      program: 'a'.repeat(600),
      firstLine: `Error: code run failed (exception): ReferenceError: ${'a'.repeat(600)} is not defined`,
    },
    {
      name: 'a first line that goes on after that wording',
      program: 'throw new ReferenceError("r is not defined in this module")',
      firstLine: 'Error: code run failed (exception): ReferenceError: r is not defined in this module',
    },
  ]

  it.each(others)('leaves $name without the sentence', async ({ program, firstLine }) => {
    const ctx = await setup()
    const failed = await runCode(ctx, program)
    expect(failed.isError).toBe(true)
    expect(failed.text.split('\n')[0]).toBe(firstLine)
    expect(failed.text).not.toContain('fresh scope')
  })
})
