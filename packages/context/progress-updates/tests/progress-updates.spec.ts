/** Node-half coverage for the progress-updates system-prompt guidance. */

import { Context } from '@neo/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import SystemPrompt from '@neo/system-prompt'
import InvariantRegistry from '@neo/invariants'
import { apply, inject, name } from '../src/index.ts'
import * as ProgressUpdatesInvariant from '../src/invariant.ts'

let ctx: Context | undefined

afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
})

describe('progress-updates node plugin', () => {
  it('exposes the cordis plugin identity and the systemPrompt injection', () => {
    expect(name).toBe('progress-updates')
    expect(inject).toEqual(['systemPrompt'])
  })

  it('registers the progress guidance only while mounted', async () => {
    ctx = new Context()
    await ctx.plugin(SystemPrompt, { persona: '' })
    const mounted = ctx.plugin({ apply, inject })
    await mounted.await()

    const section = (await ctx.systemPrompt.assemble()).sections
      .find(entry => entry.name === 'behavior:progress-updates')
    expect(section?.text).toContain('1–2 sentence update')
    expect(section?.text).toContain("what you're doing next")

    await mounted.dispose()
    expect((await ctx.systemPrompt.assemble()).sections
      .some(entry => entry.name === 'behavior:progress-updates')).toBe(false)
  })

  it('registers and reserves the package name through its invariant companion', async () => {
    const active = new Context()
    ctx = active
    await active.plugin(InvariantRegistry)
    await active.plugin(ProgressUpdatesInvariant).await()

    expect(ProgressUpdatesInvariant.name).toBe('progress-updates-invariant')
    expect(ProgressUpdatesInvariant.inject).toEqual(['invariants'])
    expect(() => { active.invariants.register('@neo/progress-updates', () => {}) })
      .toThrow(/already registered/)
  })
})
