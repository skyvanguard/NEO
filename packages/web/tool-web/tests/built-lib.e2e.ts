import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execa } from 'execa'
import { describe, expect, it } from 'vitest'
import { buildPdf } from './pdf-fixture.ts'

/**
 * Keyless built-artifact smoke: plain Node imports the package by name through its exports map and
 * reads a page and a PDF through the registered `web_fetch` tool, so the extraction runs in the
 * bundled sibling `lib/worker.cjs`. Unit tests use `src/worker.ts`; this pins the path a deployment
 * takes. The bundle embeds the extraction libraries, PDF.js included, so the check also proves the
 * worker needs nothing from `node_modules`. It skips when `lib/` is absent, and CI runs it after
 * the build.
 */

const pkgDir = fileURLToPath(new URL('..', import.meta.url))
const built = ['lib/index.js', 'lib/worker.cjs'].every(file => existsSync(join(pkgDir, file)))
  && ['../web/lib/index.js', '../../core/tools/lib/index.js', '../../core/system-prompt/lib/index.js'].every(file => existsSync(join(pkgDir, file)))

/** The canonical value of one `web_fetch` call made in plain Node over the built library. */
interface BuiltResult {
  isError: boolean
  value: { kind: string; title?: string; content: string; wordCount?: number; pages?: number }
}

/**
 * Call the built `web_fetch` in a plain Node process, over a fetch provider that answers with `body`.
 *
 * @param body - JavaScript source of the `WebFetchBody` the stub provider returns.
 */
async function fetchThroughBuiltLib(body: string): Promise<BuiltResult> {
  const script = `
    const { Context } = await import('@neo/cordis')
    const { default: SystemPrompt } = await import('@neo/system-prompt')
    const { default: ToolRuntime } = await import('@neo/tools')
    const { default: WebRuntime } = await import('@neo/web')
    const ToolWeb = await import('@neo/tool-web')
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(WebRuntime, { fetchProvider: 'stub' })
    ctx.web.registerFetchProvider({
      id: 'stub',
      available: () => true,
      fetch: request => Promise.resolve({ url: request.url, statusCode: 200, truncated: false, body: ${body} }),
    })
    await ctx.plugin(ToolWeb)
    const out = await ctx.tools.execute({ signal: new AbortController().signal, callId: 'built-1', name: 'web_fetch', arguments: { url: 'https://a.test/tides' } })
    console.log(JSON.stringify({ isError: out.isError, value: out.value }))
    process.exit(0)
  `
  const { exitCode, stdout, stderr } = await execa(process.execPath, ['--input-type=module', '-e', script], {
    cwd: pkgDir,
    stdin: 'ignore',
    timeout: 55_000,
    killSignal: 'SIGKILL',
    reject: false,
  })
  expect(exitCode, `stderr:\n${stderr}`).toBe(0)
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '') as BuiltResult
}

describe.skipIf(!built)('built lib real load path (plain node)', () => {
  it('extracts a page through lib/index.js and its lib/worker.cjs entry', async () => {
    const page = `<html><head><title>Tides</title></head><body><nav><a href="/">Home</a></nav><article><h1>Tides</h1><p>${'The sea rises and falls. '.repeat(40)}</p></article></body></html>`
    const result = await fetchThroughBuiltLib(`{ kind: 'html', content: ${JSON.stringify(page)} }`)
    expect(result.isError).toBe(false)
    // `markdown` with a title and a word count can only come from the worker: the host has no converter.
    expect(result.value.kind).toBe('markdown')
    expect(result.value.title).toBe('Tides')
    expect(result.value.wordCount).toBeGreaterThan(190)
    expect(result.value.content).toContain('The sea rises and falls.')
    expect(result.value.content).not.toContain('Home')
  })

  it('reads a PDF with the PDF.js embedded in lib/worker.cjs', async () => {
    const file = Buffer.from(buildPdf({ pages: [['Tides', 'The sea rises and falls.'], ['Twice a day.']], title: 'On tides' })).toString('base64')
    const result = await fetchThroughBuiltLib(`{ kind: 'pdf', bytes: new Uint8Array(Buffer.from('${file}', 'base64')) }`)
    expect(result.isError).toBe(false)
    expect(result.value).toMatchObject({
      kind: 'pdf',
      title: 'On tides',
      pages: 2,
      content: '[Page 1 of 2]\n\nTides\nThe sea rises and falls.\n\n[Page 2 of 2]\n\nTwice a day.',
    })
  })
})
