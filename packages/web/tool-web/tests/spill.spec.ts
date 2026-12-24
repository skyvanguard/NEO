/**
 * Showcase integration: the real `web_fetch` tool + the real spill stack
 * (`@neo/spill-local` backend + `@neo/spill-policy`), exercised through
 * `ctx.tools.execute()`. Proves the Agent Note's default local-backend path — a large
 * formatted fetch result is automatically retained and spilled with NO
 * tool-specific spill code, and the model-facing text changes ONLY by the
 * deliberate spill notice (the full formatted result lands in the spill file).
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@neo/cordis'
import { CallId } from '@neo/llm'
import { SessionId } from '@neo/session'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime from '@neo/tools'
import type { ToolExecution } from '@neo/tools'

const testToolSignal = new AbortController().signal
import WebRuntime from '@neo/web'
import * as WebFetchLocal from '@neo/web-fetch-http'
import LocalSpillStore from '@neo/spill-local'
import * as SpillPolicy from '@neo/spill-policy'
import * as ToolWeb from '@neo/tool-web'

type Handler = (req: IncomingMessage, res: ServerResponse) => void

let server: Server
let base: string
let handler: Handler
let spillRoot: string
let ctx: Context

const BODY = 'X'.repeat(4000) // formatted result is well over the policy cap
const MAX_INLINE_BYTES = 1000 // leaves room for a head/tail preview beside the notice
let maxInlineBytes = MAX_INLINE_BYTES

/**
 * The threshold the shipped base bundle configures. Read from the bundle, not copied, so that
 * changing it there re-asks the question the last describe answers.
 */
const DEPLOYED_INLINE_BYTES = Number(/^\s*maxInlineBytes: (\d+)$/m.exec(
  readFileSync(new URL('../../../bundle/base/cordis.patch.yml', import.meta.url), 'utf8'),
)?.[1])

beforeEach(async () => {
  handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(BODY) }
  server = createServer((req, res) => { handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  spillRoot = mkdtempSync(join(tmpdir(), 'neo-spill-web-'))

  ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(WebRuntime, { fetchProvider: WebFetchLocal.LOCAL_FETCH_PROVIDER_ID })
  // The policy cap is what triggers the spill (the Agent Note's separation of concerns).
  // The showcase server is loopback (127.0.0.1), so opt out of the private-address guard.
  await ctx.plugin(WebFetchLocal, { allowPrivateAddresses: true })
  await ctx.plugin(LocalSpillStore, { root: spillRoot })
  await ctx.plugin(SpillPolicy, { maxInlineBytes })
  await ctx.plugin(ToolWeb)
})

afterEach(async () => {
  await new Promise<void>(resolve => server.close(() => { resolve() }))
  rmSync(spillRoot, { recursive: true, force: true })
})

/** A web_fetch call carrying a session owner (so the policy can scope the spill). */
function fetchCall(args: Record<string, unknown> = {}): Promise<{ isError: boolean; content: { type: string; text?: string }[] }> {
  const agent = { session: { header: { id: SessionId('web-sess') } } }
  const exec = { callId: CallId('call-1'), name: 'web_fetch', arguments: { url: base, ...args }, agent, signal: testToolSignal } as unknown as ToolExecution
  return ctx.tools.execute(exec)
}

describe('web_fetch spill showcase', () => {
  it('spills a large formatted result and returns a preview + spill locator', async () => {
    const out = await fetchCall()
    expect(out.isError).toBe(false)
    const text = out.content.map(b => b.text).join('')

    // Model-facing text is a preview + notice within the cap, NOT the full body.
    expect(text.length).toBeLessThan(BODY.length)
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(MAX_INLINE_BYTES)
    expect(text).toContain(`Fetched ${base}`) // the head of the formatted result survives
    expect(text).toContain('Full formatted result stored at:')
    expect(text).toContain('Use read with offset/limit, or grep this path')

    // The spill file holds the FULL formatted result the tool returned.
    const match = /stored at: (\S+?)\. Use read/.exec(text)
    expect(match).not.toBeNull()
    const spillPath = match![1]!
    const saved = readFileSync(spillPath, 'utf8')
    // The spill file holds the full formatted result (header + the complete body), far larger
    // than the model-facing preview.
    expect(saved).toContain('(HTTP 200)')
    expect(saved).toContain(BODY)
    expect(saved.length).toBeGreaterThan(text.length)
  })
})

describe('a default web_fetch part and the deployed spill threshold', () => {
  // A long page in each script: one, two, three and four UTF-8 bytes per character.
  const PAGES = [['Latin', 'lorem ipsum '], ['accented', 'ñandú áéíóú '], ['CJK', '東京都の天気は晴れ'], ['emoji', '😀🎉']] as const

  beforeAll(() => {
    maxInlineBytes = DEPLOYED_INLINE_BYTES
  })
  afterAll(() => {
    maxInlineBytes = MAX_INLINE_BYTES
  })

  it('reads the threshold the base bundle ships', () => {
    expect(DEPLOYED_INLINE_BYTES).toBe(50_000)
  })

  it.each(PAGES)('stays inline for a long %s page', async (_script, unit) => {
    const body = unit.repeat(Math.ceil(200_000 / unit.length))
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }); res.end(body) }
    const out = await fetchCall()
    const text = out.content.map(b => b.text).join('')
    expect(text).not.toContain('Full formatted result stored at:')
    expect(text).toContain('More follows: call web_fetch again with the same url and start=')
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(DEPLOYED_INLINE_BYTES)
  })

  it('spills when the model asks for the largest part', async () => {
    handler = (_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('lorem ipsum '.repeat(20_000)) }
    const text = (await fetchCall({ max_chars: 100_000 })).content.map(b => b.text).join('')
    expect(text).toContain('Full formatted result stored at:')
  })
})
