/** Coverage for the package-owned invariant companion. */

import { describe, expect, it } from 'vitest'
import { Context } from '@neo/cordis'
import InvariantRegistry from '@neo/invariants'
import * as FoldInvariant from '../src/invariant.ts'

describe('compaction-fold invariant companion', () => {
  it('registers and reserves the package name on mount', async () => {
    const ctx = new Context()
    await ctx.plugin(InvariantRegistry)
    await ctx.plugin(FoldInvariant).await()

    expect(FoldInvariant.name).toBe('compaction-fold-invariant')
    expect(FoldInvariant.inject).toEqual(['invariants'])
    expect(() => { ctx.invariants.register('@neo/compaction-fold', () => {}) })
      .toThrow(/already registered/)

    await ctx.fiber.dispose()
  })
})
