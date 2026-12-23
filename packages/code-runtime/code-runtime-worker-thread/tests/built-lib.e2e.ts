import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { describe, expect, it } from 'vitest'

/**
 * Keyless built-artifact smoke: plain Node imports the package by name through its exports map,
 * then exercises type stripping, sibling `worker.cjs` loading, bindings, and logs. Unit tests use
 * `src/worker.ts`; this pins the downstream `lib/index.js` path. It skips when `lib/` is absent,
 * and CI runs it after the build.
 */

const pkgDir = fileURLToPath(new URL('..', import.meta.url))
const built = ['lib/index.js', 'lib/worker.cjs'].every(file => existsSync(join(pkgDir, file)))
  && existsSync(join(pkgDir, '../code-runtime/lib/index.js'))

/** What a script prints as its last line: the result of one `run`. */
interface PrintedResult {
  value?: unknown
  logs: string[]
  error?: unknown
}

/** Run one ES module script under plain Node in the package directory and parse the result it prints last. */
async function runScript(script: string): Promise<PrintedResult> {
  const { exitCode, stdout, stderr } = await execa(process.execPath, ['--input-type=module', '-e', script], {
    cwd: pkgDir,
    stdin: 'ignore',
    timeout: 55_000,
    killSignal: 'SIGKILL',
    reject: false,
  })

  expect(exitCode, `stderr:\n${stderr}`).toBe(0)
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as PrintedResult
}

describe.skipIf(!built)('built lib real load path (plain node)', () => {
  it('runs a TypeScript program with a binding through lib/index.js and its lib/worker.cjs entry', async () => {
    const result = await runScript(`
      const { Context } = await import('@neo/cordis')
      const { WorkerThreadCodeRuntime } = await import('@neo/code-runtime-worker-thread')
      const ctx = new Context()
      await ctx.plugin(WorkerThreadCodeRuntime, {})
      const result = await ctx.codeRuntime.run({
        program: 'const doubled: number = await tools.double({ n: 21 }); console.log("halfway", doubled); let failure; try { await tools.fail({}) } catch (error) { failure = { typed: error instanceof ToolCallError, name: error.name, toolName: error.toolName, message: error.message } } return { doubled, failure };',
        bindings: [{
          global: 'tools',
          functions: {
            double: async args => args.n * 2,
            fail: async () => { throw new Error('denied') },
          },
          errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
        }],
      })
      console.log(JSON.stringify(result))
      process.exit(0)
    `)

    expect(result.error).toBeUndefined()
    expect(result.value).toEqual({
      doubled: 42,
      failure: { typed: true, name: 'ToolCallError', toolName: 'fail', message: 'denied' },
    })
    expect(result.logs).toContain('halfway 42')
  })

  it('says where a program threw, and which binding call was rejected, through the bundled worker', async () => {
    // The bundle is the one place where the program and the probe that measures its frames could stop being compiled by
    // the same expression: a bundler that inlined the compile function would give the two different origins, and every
    // runtime failure would keep V8's stack without a test of the source worker noticing.
    const result = await runScript(`
      const { Context } = await import('@neo/cordis')
      const { WorkerThreadCodeRuntime } = await import('@neo/code-runtime-worker-thread')
      const ctx = new Context()
      await ctx.plugin(WorkerThreadCodeRuntime, {})
      const bindings = [{
        global: 'tools',
        functions: { ok: async () => 'ok', fail: async () => { throw new Error('denied') } },
        errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
      }]
      const thrown = await ctx.codeRuntime.run({ program: 'const cfg: { x?: number } | undefined = undefined\\nreturn cfg.x', bindings })
      const rejected = await ctx.codeRuntime.run({ program: 'await tools.ok({})\\nawait tools.fail({})', bindings })
      console.log(JSON.stringify({ logs: [], value: [thrown.error, rejected.error] }))
      process.exit(0)
    `)

    expect(result.value).toEqual([
      {
        kind: 'exception',
        message: [
          "TypeError: Cannot read properties of undefined (reading 'x')",
          'at line 2 of the program:',
          '2 | return cfg.x',
          '  |            ^',
          '    at <anonymous> (line 2:12)',
        ].join('\n'),
      },
      {
        kind: 'exception',
        message: [
          'ToolCallError: denied',
          'at line 2 of the program, in its call to tools.fail:',
          '2 | await tools.fail({})',
          '  |             ^',
          '    at <anonymous> (line 2:13)',
        ].join('\n'),
      },
    ])
  })
})
