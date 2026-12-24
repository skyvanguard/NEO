import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@neo/cordis'
import Loader, { Group } from '@neo/cordis-plugin-loader'
import Include from '@neo/cordis-plugin-include'
import LlmRuntime from '@neo/llm'
import SessionStore, { SessionId } from '@neo/session'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime from '@neo/tools'
import AgentRegistry, { type Agent } from '@neo/agent'
import AgentLoop from '@neo/agent-loop'
import { afterEach, describe, expect, it } from 'vitest'
import AgentPresets, { COMPOSITION_FILE, livePresetMounts, mountPreset, PresetMountError, rowConfigPatches } from '@neo/agent-presets'
import type { RowConfig } from '@neo/agent-presets'
import type {} from '@neo/agent-presets/types'
import { createScope } from '@neo/scope'

declare module '@neo/cordis' {
  interface Context {
    /** Published by a fixture row behind an entry-local realm. */
    fixtureIsolatedSvc: { label: string }
  }
}

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const CONTRIBUTE = join(FIXTURES, 'plugins', 'contribute.js')
const ROOTS = [
  { path: join(FIXTURES, 'system'), trust: 'system' as const },
  { path: join(FIXTURES, 'user'), trust: 'user' as const },
]

/**
 * The registries a preset contributes to and a roster on a machine that states
 * `rowConfig`, over the fixture roots unless the test brings a root of its own.
 * @param rowConfig - what the machine states; undefined leaves the key out, as a machine that states nothing does.
 * @param root - a root holding the one preset the test wrote.
 * @returns the booted context.
 */
async function machine(rowConfig: unknown, root?: string): Promise<Context> {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(FIXTURES).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.builtins.group = Group
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt, { persona: '' })
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(AgentPresets, {
    default: root === undefined ? 'standard' : 'written',
    roots: root === undefined ? ROOTS : [{ path: root, trust: 'user' as const }],
    includeUserRoot: false,
    ...(rowConfig === undefined ? {} : { rowConfig: rowConfig as RowConfig }),
  })
  return ctx
}

const writtenRoots: string[] = []
afterEach(async () => {
  await Promise.all(writtenRoots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

/**
 * Write one preset, `written`, into a root of its own.
 * @param lines - the composition, one line each.
 * @returns the root and the composition's path.
 */
async function written(lines: readonly string[]): Promise<{ root: string; path: string }> {
  const root = await mkdtemp(join(tmpdir(), 'neo-preset-row-config-'))
  writtenRoots.push(root)
  await mkdir(join(root, 'written'))
  const path = join(root, 'written', COMPOSITION_FILE)
  await writeFile(path, [...lines, ''].join('\n'))
  return { root, path }
}

/** A row that contributes one tool, named from its config. */
const toolRow = (id: string, tool?: string, indent = ''): string[] => [
  `${indent}- id: ${id}`,
  `${indent}  name: ${CONTRIBUTE}`,
  ...(tool === undefined ? [] : [`${indent}  config:`, `${indent}    tool: ${tool}`]),
]

/** Create one agent composed from `presetId`, as a factory `setup` would. */
async function agentOn(ctx: Context, id: string, presetId?: string): Promise<Agent> {
  const handle = await ctx.agents.create({
    sessionId: SessionId(id),
    setup: async (agentCtx: Context) => void await ctx.agentPresets.mount(agentCtx, presetId),
  })
  return handle.agent
}

const toolNames = (ctx: Context, agent: Agent): string[] =>
  ctx.tools.schemas(agent).map(schema => schema.name).sort()

describe('a deployment that states config for the rows of its presets', () => {
  it('mounts a preset as it ships when it states nothing', async () => {
    const silent = await machine(undefined)
    expect(toolNames(silent, await agentOn(silent, 's1', 'standard'))).toEqual(['alpha'])
    const empty = await machine({})
    expect(toolNames(empty, await agentOn(empty, 's1', 'standard'))).toEqual(['alpha'])
  })

  it('lays a stated key over the row and keeps the keys only the preset states', async () => {
    // The row ships `service` and `label`; this machine states the label alone.
    const host = await machine({ svc: { label: 'of this machine' } })
    const agent = await agentOn(host, 's1', 'isolated')
    // Still published under the name the preset gave it, with the label the machine stated.
    expect(host.agentPresets.serviceFor(agent, 'fixtureIsolatedSvc')).toEqual({ label: 'of this machine' })
  })

  it('reaches every preset that has the row and leaves a preset without it as it ships', async () => {
    const host = await machine({ alpha: { tool: 'alpha-here' }, beta: { tool: 'beta-here' } })
    // `standard` has no `beta` row and `minimal` no `alpha`: each takes what names a row it has.
    expect(toolNames(host, await agentOn(host, 's1', 'standard'))).toEqual(['alpha-here'])
    expect(toolNames(host, await agentOn(host, 's2', 'minimal'))).toEqual(['beta-here'])
  })

  it('reaches a row inside a group, and gives a row that states no config its first keys', async () => {
    const { root } = await written([
      '- id: nested',
      '  name: cordis:group',
      '  group: true',
      '  config:',
      ...toolRow('inner', 'inner', '    '),
      ...toolRow('bare'),
    ])
    const host = await machine({ inner: { tool: 'inner-here' }, bare: { tool: 'bare-here' } }, root)
    expect(toolNames(host, await agentOn(host, 's1'))).toEqual(['bare-here', 'inner-here'])
  })

  it('reads the composition in the loader\'s dialect, and leaves an expression in a row for the row', async () => {
    const { root } = await written([
      '- id: svc',
      `  name: ${join(FIXTURES, 'plugins', 'global-service.js')}`,
      '  isolate:',
      '    fixtureIsolatedSvc: true',
      '  config:',
      '    service: fixtureIsolatedSvc',
      '    label: !!js "\'resolved \' + \'in the row\'"',
    ])
    // A key the row does not read: the row's own two keys pass through the roster's reading of the file.
    const host = await machine({ svc: { unread: true } }, root)
    const agent = await agentOn(host, 's1')
    expect(host.agentPresets.serviceFor(agent, 'fixtureIsolatedSvc')).toEqual({ label: 'resolved in the row' })
  })

  it('leaves the file as it ships', async () => {
    const path = join(FIXTURES, 'system', 'standard', COMPOSITION_FILE)
    const shipped = await readFile(path, 'utf8')
    const host = await machine({ alpha: { tool: 'alpha-here' } })
    await agentOn(host, 's1', 'standard')
    expect(await readFile(path, 'utf8')).toBe(shipped)
  })

  it('lays the stated keys over the file again when the file changes', async () => {
    const { root, path } = await written([...toolRow('stated', 'as-shipped'), ...toolRow('other', 'before')])
    const host = await machine({ stated: { tool: 'stated-here' } }, root)
    expect(toolNames(host, await agentOn(host, 's1'))).toEqual(['before', 'stated-here'])
    await writeFile(path, [...toolRow('stated', 'as-shipped'), ...toolRow('other', 'after-the-edit'), ''].join('\n'))
    expect(toolNames(host, await agentOn(host, 's2'))).toEqual(['after-the-edit', 'stated-here'])
  })

  it('refuses the session, naming the row, when a stated row holds rows and not keys', async () => {
    const { root, path } = await written(['- id: nested', '  name: cordis:group', '  group: true', '  config:', ...toolRow('inner', 'inner', '    ')])
    const host = await machine({ nested: { tool: 'never' } }, root)
    // Counted around the attempt: the registry of live mounts is the process's, and earlier tests wrote presets of this id.
    const before = livePresetMounts().length
    const refused = await agentOn(host, 's1').catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(PresetMountError)
    expect((refused as Error).message).toContain('rowConfig.nested names a row that cannot take config keys')
    expect((refused as Error).message).toContain(path)
    expect(livePresetMounts()).toHaveLength(before)
  })

  it('refuses a composition it cannot read once keys are stated for its rows', async () => {
    const host = await machine({})
    const scope = createScope(host, { test: 'row-config-unreadable' })
    const path = join(FIXTURES, 'system', 'not-there', COMPOSITION_FILE)
    const refused = await mountPreset(scope.ctx, { id: 'not-there', trust: 'system', path }, { alpha: { tool: 'x' } })
      .catch((error: unknown) => error)
    expect(refused).toBeInstanceOf(PresetMountError)
    expect((refused as Error).message).toContain(path)
  })

  it.each([
    [{ alpha: 'a path' }],
    [{ alpha: ['a', 'list'] }],
    [[{ alpha: { tool: 'x' } }]],
    ['alpha'],
  ])('refuses %j when the roster loads: it is not keys by row id', async (rowConfig) => {
    await expect(machine(rowConfig)).rejects.toThrow('expected object')
  })
})

describe('the patches a row config means for one composition', () => {
  const STATED: RowConfig = { a: { stated: 1 } }

  it('lays the stated keys over the row\'s own', () => {
    const rows = [{ id: 'a', name: 'x', config: { own: 'kept', stated: 'replaced' } }]
    expect(rowConfigPatches(rows, STATED)).toEqual([{ id: 'a', config: { own: 'kept', stated: 1 } }])
    expect(rows).toEqual([{ id: 'a', name: 'x', config: { own: 'kept', stated: 'replaced' } }])
  })

  it.each([
    ['no config', { id: 'a' }],
    ['an empty config', { id: 'a', config: null }],
  ])('gives a row with %s the stated keys alone', (_label, row) => {
    expect(rowConfigPatches([row], STATED)).toEqual([{ id: 'a', config: { stated: 1 } }])
  })

  it.each([
    ['a composition that is not a list', { id: 'a' }],
    ['a composition that was not read', undefined],
    ['a composition without the row', [{ id: 'b', config: { own: 1 } }]],
  ])('yields nothing for %s', (_label, rows) => {
    expect(rowConfigPatches(rows, STATED)).toEqual([])
  })

  it('passes over what is not a row, and a row without an id', () => {
    expect(rowConfigPatches([null, 5, 'a', { name: 'no-id', config: { own: 1 } }, { id: 'a' }], STATED))
      .toEqual([{ id: 'a', config: { stated: 1 } }])
    // An empty id is no id to the include, which would refuse a patch for it.
    expect(rowConfigPatches([{ id: '', config: { own: 1 } }], { '': { stated: 1 } })).toEqual([])
  })

  it('takes a key stated without a value as not stated', () => {
    const rows = [{ id: 'a', config: { empty: 'the preset\'s', nothing: 'the preset\'s', falsy: 'the preset\'s' } }]
    expect(rowConfigPatches(rows, { a: { empty: null, nothing: undefined, falsy: 0 } }))
      .toEqual([{ id: 'a', config: { empty: 'the preset\'s', nothing: 'the preset\'s', falsy: 0 } }])
  })

  it('refuses a stated value that cannot be copied, naming where it is stated', () => {
    expect(() => rowConfigPatches([{ id: 'a' }], { a: { resolve: () => '/somewhere' } }))
      .toThrow('rowConfig.a holds a value that cannot be copied')
  })

  it('lands on the later of two rows with one id, as the include does', () => {
    const rows = [{ id: 'a', config: { from: 'first' } }, { id: 'g', group: true, config: [{ id: 'a', config: { from: 'second' } }] }]
    expect(rowConfigPatches(rows, STATED)).toEqual([{ id: 'a', config: { from: 'second', stated: 1 } }])
  })

  it('does not reach into a list of rows that is not a group\'s', () => {
    expect(rowConfigPatches([{ id: 'outer', config: [{ id: 'a' }] }], STATED)).toEqual([])
  })

  it.each([
    ['a group', { id: 'a', group: true, config: [{ id: 'inner' }] }],
    ['a group without rows', { id: 'a', group: true }],
    ['a list', { id: 'a', config: ['x'] }],
    ['an expression', { id: 'a', config: { __jsExpr: 'somewhere.config' } }],
    ['a scalar', { id: 'a', config: 5 }],
  ])('refuses a stated row whose config is %s', (_label, row) => {
    expect(() => rowConfigPatches([row], STATED)).toThrow('rowConfig.a names a row that cannot take config keys')
  })

  it('copies what is stated for each composition', () => {
    const stated = { a: { nested: { list: [1] } } }
    const rows = [{ id: 'a' }]
    const [first] = rowConfigPatches(rows, stated)
    const [second] = rowConfigPatches(rows, stated)
    expect(first?.config).toEqual({ nested: { list: [1] } })
    expect((first?.config as typeof stated.a).nested).not.toBe(stated.a.nested)
    expect((first?.config as typeof stated.a).nested).not.toBe((second?.config as typeof stated.a).nested)
  })
})
