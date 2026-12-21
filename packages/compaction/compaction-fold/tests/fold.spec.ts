/** Unit coverage for the reversible inter-turn fold core (ReFold Phase 1). */

import { describe, expect, it } from 'vitest'
import {
  LABEL_MAX_CHARS,
  codePointLength,
  renderFoldStub,
  resolveFoldConfig,
  sanitizeLabel,
} from '../src/config.ts'
import { foldRepeated } from '../src/fold.ts'
import type { FoldDecision, FoldableUnit, FoldedUnit, KeptUnit } from '../src/types.ts'

function unit(id: string, foldKey: string | undefined, chars: number, label = id): FoldableUnit {
  return foldKey === undefined ? { id, chars, label } : { id, foldKey, chars, label }
}

/** Indexed access that fails loudly instead of yielding `undefined`. */
function at(units: readonly FoldDecision[], index: number): FoldDecision {
  const value = units[index]
  if (value === undefined) throw new Error(`no unit at index ${index}`)
  return value
}

function foldedAt(units: readonly FoldDecision[], index: number): FoldedUnit {
  const value = at(units, index)
  if (!value.folded) throw new Error(`unit ${index} expected folded`)
  return value
}

function keptAt(units: readonly FoldDecision[], index: number): KeptUnit {
  const value = at(units, index)
  if (value.folded) throw new Error(`unit ${index} expected kept`)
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

describe('sanitizeLabel', () => {
  it('collapses whitespace, newlines, and control characters to single spaces', () => {
    expect(sanitizeLabel('read\n  a.txt\tnow ')).toBe('read a.txt now')
    expect(sanitizeLabel('a\u0000\u001b\u0085b')).toBe('a b')
  })

  it('keeps a label of exactly the bound without truncating', () => {
    const exact = 'x'.repeat(LABEL_MAX_CHARS)
    expect(sanitizeLabel(exact)).toBe(exact)
  })

  it('truncates past the bound by code point, not UTF-16 unit', () => {
    const result = sanitizeLabel('😀'.repeat(LABEL_MAX_CHARS + 50))
    expect(codePointLength(result)).toBe(LABEL_MAX_CHARS)
    expect(result.endsWith('…')).toBe(true)
  })
})

describe('renderFoldStub', () => {
  it('renders the exact one-line stub naming no id', () => {
    expect(renderFoldStub('read a.txt', 4096))
      .toBe('[folded: read a.txt — identical content shown earlier; 4096 chars elided]')
  })

  it('sanitizes the label it embeds', () => {
    expect(renderFoldStub('a\nb', 10)).toContain('a b')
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
  })

  it('never folds a unit with an empty fold key', () => {
    const result = foldRepeated([unit('a', '', 9999), unit('b', '', 9999)], config)
    expect(result.foldedIds).toEqual([])
  })

  it('never folds a repeated payload below minChars even when a stub would shrink it', () => {
    // 99 chars exceeds the ~62-char stub, so only the minChars gate keeps it full.
    const result = foldRepeated([unit('a', 'k', 99), unit('b', 'k', 99)], config)
    expect(result.foldedIds).toEqual([])
  })

  it('keeps a single eligible occurrence in full', () => {
    const result = foldRepeated([unit('a', 'k', 500)], config)
    expect(keptAt(result.units, 0).id).toBe('a')
    expect(result.charsSaved).toBe(0)
  })

  it('folds a duplicate whose size equals minChars exactly', () => {
    const result = foldRepeated([unit('a', 'k', 100), unit('b', 'k', 100)], config)
    expect(result.foldedIds).toEqual(['b'])
  })

  it('keeps the first occurrence and folds a later duplicate pointing back to it', () => {
    const result = foldRepeated(
      [unit('a', 'k', 500, 'read x'), unit('x', 'other', 500), unit('c', 'k', 500, 'read x')],
      config,
    )
    expect(keptAt(result.units, 0).id).toBe('a')
    expect(keptAt(result.units, 1).id).toBe('x')
    const c = foldedAt(result.units, 2)
    expect(c.canonicalId).toBe('a')
    expect(c.stub).toContain('read x')
    expect(c.charsSaved).toBe(500 - codePointLength(renderFoldStub('read x', 500)))
    expect(result.foldedIds).toEqual(['c'])
    expect(result.charsSaved).toBe(c.charsSaved)
  })

  it('folds every later duplicate of a key and aggregates net savings', () => {
    const result = foldRepeated(
      [unit('a', 'k', 300), unit('b', 'k', 300), unit('c', 'k', 300)],
      config,
    )
    expect(result.foldedIds).toEqual(['b', 'c'])
    expect(result.charsSaved).toBe(foldedAt(result.units, 1).charsSaved + foldedAt(result.units, 2).charsSaved)
  })

  it('leaves an already-folded stub unchanged when a further duplicate arrives', () => {
    const two = foldRepeated([unit('a', 'k', 500), unit('b', 'k', 500)], config)
    const three = foldRepeated([unit('a', 'k', 500), unit('b', 'k', 500), unit('c', 'k', 500)], config)
    expect(foldedAt(three.units, 1).stub).toBe(foldedAt(two.units, 1).stub)
  })

  it('folds interleaved repeated groups independently', () => {
    const result = foldRepeated(
      [unit('p', 'k1', 500), unit('q', 'k2', 500), unit('r', 'k1', 500), unit('s', 'k2', 500)],
      config,
    )
    expect(result.foldedIds).toEqual(['r', 's'])
    expect(foldedAt(result.units, 2).canonicalId).toBe('p')
    expect(foldedAt(result.units, 3).canonicalId).toBe('q')
  })

  it('restores every duplicate of a key through the unfolded set (reversibility)', () => {
    const units = [unit('a', 'k', 500), unit('c', 'k', 500)]
    expect(foldRepeated(units, config).foldedIds).toEqual(['c'])
    const restored = foldRepeated(units, config, new Set(['c']))
    expect(restored.foldedIds).toEqual([])
    expect(keptAt(restored.units, 1).id).toBe('c')
  })

  it('restores one duplicate while a later one still folds to the canonical', () => {
    const units = [unit('a', 'k', 500), unit('b', 'k', 500), unit('c', 'k', 500)]
    const restored = foldRepeated(units, config, new Set(['b']))
    expect(restored.foldedIds).toEqual(['c'])
    expect(keptAt(restored.units, 1).id).toBe('b')
    expect(foldedAt(restored.units, 2).canonicalId).toBe('a')
  })

  it('restoring the canonical changes no other decision', () => {
    const units = [unit('a', 'k', 500), unit('b', 'k', 500), unit('c', 'k', 500)]
    expect(foldRepeated(units, config, new Set(['a']))).toEqual(foldRepeated(units, config))
  })

  it('folds only when the stub is strictly smaller than the payload', () => {
    const tiny = resolveFoldConfig({ minChars: 1 })
    // The stub for a one-char label at a two-digit size is 62 code points, so a
    // 62-char payload breaks even (not folded) and a 63-char one saves one.
    const equal = 62
    expect(codePointLength(renderFoldStub('b', equal))).toBe(equal)
    const atEqual = foldRepeated([unit('a', 'k', equal, 'b'), unit('b', 'k', equal, 'b')], tiny)
    expect(atEqual.foldedIds).toEqual([])
    const over = foldRepeated([unit('a', 'k', equal + 1, 'b'), unit('b', 'k', equal + 1, 'b')], tiny)
    expect(over.foldedIds).toEqual(['b'])
    expect(foldedAt(over.units, 1).charsSaved).toBe(1)
  })

  it('never mutates its inputs and returns deeply frozen output', () => {
    const units = Object.freeze([
      Object.freeze(unit('a', 'k', 500)),
      Object.freeze(unit('b', 'k', 500)),
    ])
    const unfolded = Object.freeze(new Set<string>())
    const result = foldRepeated(units, config, unfolded)

    expect(units).toEqual([unit('a', 'k', 500), unit('b', 'k', 500)])
    expect(unfolded.size).toBe(0)
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.units)).toBe(true)
    expect(Object.isFrozen(result.foldedIds)).toBe(true)
    expect(result.units.every(entry => Object.isFrozen(entry))).toBe(true)
  })
})
