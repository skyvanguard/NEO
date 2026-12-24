/**
 * The third-party memory examples stay config-only. This suite parses every
 * checked-in overlay, verifies its package pin, transport, and secret handling, then replaces
 * only the upstream endpoint with the package-owned keyless MCP fixture and
 * proves the real Cordis Loader discovers a tool through the generic bridge.
 * The reference overlay also chooses where its graph file lives; that choice
 * is evaluated by the Loader against a scratch home directory.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@neo/cordis'
import type { PatchOptions } from '@neo/cordis-plugin-include'
import { boot, loadOverlayPatches } from '@neo/app-boot'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime from '@neo/tools'
import * as McpClient from '@neo/mcp-client/src/index.ts'

interface ExampleContract {
  file: string
  id: string
  serverName: string
  transport: 'stdio' | 'streamable-http'
  pin: string
}

interface InsertedRow {
  id?: string
  name?: string
  config?: Record<string, unknown>
}

const root = resolve(import.meta.dirname, '../../..')
const exampleDir = resolve(root, 'examples/mcp-memory')
const baseConfig = resolve(import.meta.dirname, 'fixtures/memory-mcp-base.cordis.yml')
const fixtureServer = resolve(root, 'packages/mcp/mcp-client/tests/fixture-server.ts')

const examples: ExampleContract[] = [
  {
    file: 'memorix.cordis.yml',
    id: 'memory-memorix',
    serverName: 'memorix',
    transport: 'stdio',
    pin: '1.3.0',
  },
  {
    file: 'mcp-reference-memory.cordis.yml',
    id: 'memory-mcp-reference',
    serverName: 'reference_memory',
    transport: 'stdio',
    pin: '2026.7.4',
  },
  {
    file: 'engram.cordis.yml',
    id: 'memory-engram',
    serverName: 'engram',
    transport: 'stdio',
    pin: '1.20.0',
  },
]

const liveContexts = new Set<Context>()

afterEach(async () => {
  await Promise.all([...liveContexts].map(async ctx => ctx.fiber.dispose()))
  liveContexts.clear()
})

function insertedRow(patches: PatchOptions[]): InsertedRow {
  expect(patches).toHaveLength(1)
  const insert = patches[0]?.insert
  expect(insert).toHaveLength(1)
  return insert?.[0] as InsertedRow
}

async function waitForTool(ctx: Context, name: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!ctx.tools.schemas().some(schema => schema.name === name)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${name}`)
    await new Promise(resolveWait => setTimeout(resolveWait, 25))
  }
}

describe('third-party memory MCP example overlays', () => {
  it.each(examples)('parses $file with the documented generic plugin fields', (contract) => {
    const file = resolve(exampleDir, contract.file)
    const source = readFileSync(file, 'utf8')
    const row = insertedRow(loadOverlayPatches('memory-mcp-config-test', file))

    expect(row.id).toBe(contract.id)
    expect(row.name).toBe('@neo/mcp-client')
    expect(row.config?.serverName).toBe(contract.serverName)
    expect(row.config?.transport).toBe(contract.transport)
    expect(source.split('\n', 1)[0]).toContain(contract.pin)
    expect(source).not.toMatch(/\bsk-[A-Za-z0-9_-]{8,}\b/)
    expect(source).not.toContain('LLM_API_KEY')
  })

  it.each(examples)('loads $file and discovers a keyless fixture tool', async (contract) => {
    const patches = loadOverlayPatches(
      'memory-mcp-config-test',
      resolve(exampleDir, contract.file),
    )
    // The static config gate verifies the checked-in bare package specifier.
    // The unit test maps it to the source module so a clean checkout needs no
    // prebuilt `lib/` artifacts before proving the Loader/MCP behavior.
    insertedRow(patches).name = 'cordis:memory-test-mcp-client'
    const fixturePatch: PatchOptions = {
      id: contract.id,
      config: {
        serverName: contract.serverName,
        transport: 'stdio',
        command: process.execPath,
        args: [fixtureServer],
        env: {},
        cwd: root,
        toolCallTimeoutMs: 5_000,
      },
    }
    const ctx = await boot(
      'memory-mcp-config-test',
      baseConfig,
      [...patches, fixturePatch],
      (ctx) => {
        liveContexts.add(ctx)
        ctx.loader.builtins['memory-test-system-prompt'] = SystemPrompt
        ctx.loader.builtins['memory-test-tools'] = ToolRuntime
        ctx.loader.builtins['memory-test-mcp-client'] = McpClient
      },
    )
    await waitForTool(ctx, `mcp__${contract.serverName}__greet`)
  }, 15_000)
})

describe('MCP reference memory graph location', () => {
  const CURRENT = '.neo-mcp-reference-memory.jsonl'
  const LEGACY = '.dsh-mcp-reference-memory.jsonl'
  const homes: string[] = []

  afterEach(() => {
    vi.unstubAllEnvs()
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  })

  /**
   * Boot the reference overlay over a stand-in for the MCP client, so nothing
   * is spawned, and read the graph path the Loader evaluated for it.
   */
  async function graphPath(existing: readonly string[], override = ''): Promise<{ home: string; path: unknown }> {
    const home = mkdtempSync(join(tmpdir(), 'neo-memory-graph-'))
    homes.push(home)
    for (const name of existing) writeFileSync(join(home, name), '')
    // os.homedir() reads HOME on POSIX and USERPROFILE on Windows.
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    vi.stubEnv('MEMORY_FILE_PATH', override)
    const patches = loadOverlayPatches(
      'memory-mcp-config-test',
      resolve(exampleDir, 'mcp-reference-memory.cordis.yml'),
    )
    insertedRow(patches).name = 'cordis:memory-test-stand-in'
    const ctx = await boot('memory-mcp-config-test', baseConfig, patches, (ctx) => {
      liveContexts.add(ctx)
      ctx.loader.builtins['memory-test-system-prompt'] = SystemPrompt
      ctx.loader.builtins['memory-test-tools'] = ToolRuntime
      ctx.loader.builtins['memory-test-stand-in'] = { name: 'memory-test-stand-in', apply: () => {} }
    })
    const entry = [...ctx.loader.entries()].find(candidate => candidate.options.id === 'memory-mcp-reference')
    const config = entry?.fiber?.config as { env?: Record<string, unknown> } | undefined
    return { home, path: config?.env?.['MEMORY_FILE_PATH'] }
  }

  it('stores the graph under the neo name in a home that has neither file', async () => {
    const { home, path } = await graphPath([])
    expect(path).toBe(join(home, CURRENT))
  })

  it('keeps serving a pre-rename dsh graph while the neo file does not exist', async () => {
    const { home, path } = await graphPath([LEGACY])
    expect(path).toBe(join(home, LEGACY))
  })

  it('prefers the neo graph once both files exist', async () => {
    const { home, path } = await graphPath([LEGACY, CURRENT])
    expect(path).toBe(join(home, CURRENT))
  })

  it('lets MEMORY_FILE_PATH override either file', async () => {
    const { path } = await graphPath([LEGACY, CURRENT], ' /elsewhere/graph.jsonl ')
    expect(path).toBe('/elsewhere/graph.jsonl')
  })
})
