/** Configuration resolution and stub rendering for reversible inter-turn folds. */

import type { FoldConfig, ResolvedFoldConfig } from './types.ts'

/** Default minimum payload size worth folding, in code points. */
export const FOLD_MIN_CHARS_DEFAULT = 2048

const FOLD_CONFIG_KEYS: ReadonlySet<string> = new Set(['minChars'])

/**
 * Count Unicode code points without splitting surrogate pairs.
 * @param text - text to measure.
 * @returns the Unicode code-point count.
 */
export function codePointLength(text: string): number {
  return Array.from(text).length
}

/**
 * Render the one-line, reversible stub that replaces a folded unit. The stub
 * names the later occurrence so the model can see what it duplicates and ask
 * for it back; restoring the unit is a caller operation (see `foldRepeated`).
 * @param label - the unit's short label.
 * @param charsSaved - payload code points elided.
 * @param supersededBy - id of the later identical unit kept in full.
 * @returns the stub text.
 */
export function renderFoldStub(label: string, charsSaved: number, supersededBy: string): string {
  return `[folded: ${label} — identical to a later occurrence (${supersededBy}); `
    + `${charsSaved} chars elided, restore to expand]`
}

/**
 * Resolve and validate fold configuration.
 * @param config - raw configuration.
 * @returns a detached, immutable configuration.
 * @throws when a key is unknown or `minChars` is not a positive integer.
 */
export function resolveFoldConfig(config: FoldConfig = {}): ResolvedFoldConfig {
  for (const key of Object.keys(config)) {
    if (!FOLD_CONFIG_KEYS.has(key)) {
      throw new Error(`FoldConfig: unknown key "${key}" (allowed: minChars)`)
    }
  }
  const minChars = config.minChars ?? FOLD_MIN_CHARS_DEFAULT
  if (!Number.isInteger(minChars) || minChars <= 0) {
    throw new Error(`FoldConfig: minChars (${minChars}) must be a positive integer`)
  }
  return Object.freeze({ minChars })
}
