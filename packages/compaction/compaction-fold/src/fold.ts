/**
 * Pure, reversible inter-turn folding core (ReFold Phase 1).
 *
 * Given model-visible units in history order, replace every earlier occurrence
 * of a repeated payload with a short stub, keeping the latest occurrence in
 * full. The fold is a pure function of the units, the config, and an `unfolded`
 * exception set, so it is trivially reversible: add an id to `unfolded` and the
 * unit comes back in full on the next pass. Durable content is never mutated
 * here — this core only decides what the model-visible projection should be.
 */

import { renderFoldStub } from './config.ts'
import type { FoldableUnit, FoldedUnit, FoldResult, ResolvedFoldConfig } from './types.ts'

/** Whether a unit is large enough and identifiable enough to fold. */
function isEligible(unit: FoldableUnit, minChars: number): boolean {
  return unit.foldKey !== undefined && unit.chars >= minChars
}

/**
 * Fold earlier duplicates of each repeated payload to a stub, keeping the last.
 * @param units - foldable units in history order.
 * @param config - resolved fold configuration.
 * @param unfolded - ids to keep in full even when they would otherwise fold;
 *   this is the reversibility seam (a restored unit stays expanded).
 * @returns the per-unit fold decisions and the aggregate savings.
 */
export function foldRepeated(
  units: readonly FoldableUnit[],
  config: ResolvedFoldConfig,
  unfolded: ReadonlySet<string> = new Set<string>(),
): FoldResult {
  const latestByKey = new Map<string, { readonly index: number; readonly id: string }>()
  units.forEach((unit, index) => {
    if (isEligible(unit, config.minChars)) {
      // A later eligible occurrence of the same key supersedes earlier ones.
      latestByKey.set(unit.foldKey as string, { index, id: unit.id })
    }
  })

  let charsSaved = 0
  const foldedIds: string[] = []
  const decided: FoldedUnit[] = units.map((unit, index) => {
    const latest = isEligible(unit, config.minChars)
      ? latestByKey.get(unit.foldKey as string)
      : undefined
    // Keep in full when ineligible, when this is the latest occurrence, or when
    // the caller restored it through the `unfolded` exception set.
    if (latest === undefined || latest.index === index || unfolded.has(unit.id)) {
      return Object.freeze({ id: unit.id, folded: false, stub: '', charsSaved: 0 })
    }
    charsSaved += unit.chars
    foldedIds.push(unit.id)
    return Object.freeze({
      id: unit.id,
      folded: true,
      stub: renderFoldStub(unit.label, unit.chars, latest.id),
      supersededBy: latest.id,
      charsSaved: unit.chars,
    })
  })

  return Object.freeze({
    units: Object.freeze(decided),
    charsSaved,
    foldedIds: Object.freeze(foldedIds),
  })
}
