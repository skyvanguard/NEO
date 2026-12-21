/**
 * Pure, reversible inter-turn folding core (ReFold Phase 1).
 *
 * Given model-visible units in history order, keep the FIRST occurrence of each
 * repeated payload in full and replace every later occurrence with a short stub
 * that points back to the full copy shown earlier. Keeping the first occurrence
 * (not the last) leaves the KV-cache prefix up to it untouched: only the later,
 * duplicate regions turn into stubs. The fold is a pure function of the units,
 * the config, and an `unfolded` exception set, so it is trivially reversible —
 * add an id to `unfolded` and that unit comes back in full on the next pass.
 * Durable content is never mutated here; this core only decides the
 * model-visible projection.
 */

import { codePointLength, renderFoldStub } from './config.ts'
import type { FoldableUnit, FoldDecision, FoldResult, ResolvedFoldConfig } from './types.ts'

/** A unit large enough and identifiable enough to fold (narrows `foldKey` to a non-empty string). */
function isEligible(
  unit: FoldableUnit,
  minChars: number,
): unit is FoldableUnit & { readonly foldKey: string } {
  return unit.foldKey !== undefined && unit.foldKey !== '' && unit.chars >= minChars
}

/** Keep a unit in full. */
function keep(id: string): FoldDecision {
  return Object.freeze({ id, folded: false as const })
}

/**
 * Fold later duplicates of each repeated payload to a stub, keeping the first
 * occurrence in full.
 * @param units - foldable units in history order.
 * @param config - resolved fold configuration.
 * @param unfolded - ids to keep in full even when they would otherwise fold;
 *   this is the reversibility seam (a restored unit stays expanded).
 * @returns the per-unit fold decisions and the aggregate net savings.
 */
export function foldRepeated(
  units: readonly FoldableUnit[],
  config: ResolvedFoldConfig,
  unfolded: ReadonlySet<string> = new Set<string>(),
): FoldResult {
  // The first eligible occurrence of each key is the canonical full copy.
  const canonicalIdByKey = new Map<string, string>()
  units.forEach(unit => {
    if (isEligible(unit, config.minChars) && !canonicalIdByKey.has(unit.foldKey)) {
      canonicalIdByKey.set(unit.foldKey, unit.id)
    }
  })

  let charsSaved = 0
  const foldedIds: string[] = []
  const decided: FoldDecision[] = units.map(unit => {
    if (!isEligible(unit, config.minChars) || unfolded.has(unit.id)) return keep(unit.id)

    // isEligible holds here, so the first pass registered this key: the get is
    // defined by construction. The first occurrence is the canonical full copy.
    const canonicalId = canonicalIdByKey.get(unit.foldKey) as string
    if (canonicalId === unit.id) return keep(unit.id)

    const stub = renderFoldStub(unit.label, unit.chars)
    const netSaved = unit.chars - codePointLength(stub)
    // A stub that is no smaller than the payload would not shrink the view.
    if (netSaved <= 0) return keep(unit.id)

    charsSaved += netSaved
    foldedIds.push(unit.id)
    return Object.freeze({
      id: unit.id,
      folded: true as const,
      stub,
      canonicalId,
      charsSaved: netSaved,
    })
  })

  return Object.freeze({
    units: Object.freeze(decided),
    charsSaved,
    foldedIds: Object.freeze(foldedIds),
  })
}
