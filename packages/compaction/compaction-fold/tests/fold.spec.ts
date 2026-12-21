/** Unit coverage for the reversible inter-turn fold core (ReFold Phase 1). */

import { describe, expect, it } from 'vitest'
import { codePointLength, renderFoldStub, resolveFoldConfig } from '../src/config.ts'
import { foldRepeated } from '../src/fold.ts'
import type { FoldableUnit, FoldedUnit } from '../src/types.ts'

function unit(id: string, foldKey: string | undefined, chars: number, label = id): FoldableUnit {
  return foldKey === undefined ? { id, chars, label } : { id, foldKey, chars, label }
}

/** Indexed access that fails loudly instead of yielding `undefined`. */
function at(units: readonly FoldedUnit[], index: number): FoldedUnit {
  const value = units[index]
  if (value === undefined) throw new Error(`no unit at index ${index}`)
  return value
}

describe('resolveFoldConfig', () => {
  it('defaults minChars when omitted', () => {
    expect(resolveFoldConfig()).toEqual({ minChars: 2048 })
  })

  it('keeps a valid custom minChars', () => {
    expect(resolveFoldConfig({ minChars: 10 })).toEqual({ minChars: 10 })
  })

  it('rejects an unknown key', () => {
    expect(() => resolveFoldConfig({ nope: 1 } as never)).toThrow('unknown key "nope"')
  })

  it('rejects a non-positive minChars', () => {
    expect(() => resolveFoldConfig({ minChars: 0 })).toThrow('must be a positive integer')
  })

  it('rejects a non-integer minChars', () => {
    expect(() => resolveFoldConfig({ minChars: 3.5 })).toThrow('must be a positive integer')
  })
})

describe('codePointLength', () => {
  it('counts astral code points as one each', () => {
    expect(codePointLength('a😀b')).toBe(3)
  })
})

describe('renderFoldStub', () => {
  it('names the superseding unit and the elided size', () => {
    const stub = renderFoldStub('read a.txt', 4096, 'm9')
    expect(stub).toContain('read a.txt')
    expect(stub).toContain('(m9)')
    expect(stub).toContain('4096 chars elided')
  })
})

describe('foldRepeated', () => {
  const config = resolveFoldConfig({ minChars: 100 })

  it('folds nothing for an empty history', () => {
    const result = foldRepeated([], config)
    expect(result.units).toEqual([])
    expect(result.charsSaved).toBe(0)
    expect(result.foldedIds).toEqual([])
  })

  it('never folds a unit without a fold key', () => {
    const result = foldRepeated([unit('a', undefined, 9999), unit('b', undefined, 9999)], config)
    expect(result.foldedIds).toEqual([])
    expect(result.units.every(entry => !entry.folded)).toBe(true)
  })

  it('never folds a repeated payload below minChars', () => {
    const result = foldRepeated([unit('a', 'k', 50), unit('b', 'k', 50)], config)
    expect(result.foldedIds).toEqual([])
  })

  it('keeps a single eligible occurrence in full', () => {
    const result = foldRepeated([unit('a', 'k', 500)], config)
    expect(at(result.units, 0).folded).toBe(false)
    expect(result.charsSaved).toBe(0)
  })

  it('folds earlier duplicates and keeps the latest in full', () => {
    const result = foldRepeated(
      [unit('a', 'k', 500, 'read x'), unit('b', 'other', 500), unit('c', 'k', 500)],
      config,
    )
    const a = at(result.units, 0)
    const c = at(result.units, 2)
    expect(a.folded).toBe(true)
    expect(a.supersededBy).toBe('c')
    expect(a.stub).toContain('read x')
    expect(a.charsSaved).toBe(500)
    expect(c.folded).toBe(false)
    expect(result.charsSaved).toBe(500)
    expect(result.foldedIds).toEqual(['a'])
  })

  it('restores a unit listed in the unfolded exception set (reversibility)', () => {
    const units = [unit('a', 'k', 500), unit('c', 'k', 500)]
    expect(foldRepeated(units, config).foldedIds).toEqual(['a'])
    const restored = foldRepeated(units, config, new Set(['a']))
    expect(restored.foldedIds).toEqual([])
    expect(at(restored.units, 0).folded).toBe(false)
  })

  it('aggregates savings across several folded units', () => {
    const result = foldRepeated(
      [unit('a', 'k', 300), unit('b', 'k', 300), unit('c', 'k', 300)],
      config,
    )
    expect(result.foldedIds).toEqual(['a', 'b'])
    expect(result.charsSaved).toBe(600)
  })
})
