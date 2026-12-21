/** Configuration resolution and stub rendering for reversible inter-turn folds. */

import type { FoldConfig, ResolvedFoldConfig } from './types.ts'

/** Default minimum payload size worth folding, in code points. */
export const FOLD_MIN_CHARS_DEFAULT = 2048

/** Longest label kept in a stub, in code points; longer labels are truncated. */
export const LABEL_MAX_CHARS = 120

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
 * Normalize a label for a single-line stub: collapse every run of whitespace
 * or control characters (newlines and NUL included, so a label cannot break
 * the stub onto another line or smuggle stray/terminal-hostile bytes) to one
 * space, trim, and truncate to {@link LABEL_MAX_CHARS}.
 * @param label - raw label.
 * @returns the sanitized, bounded label.
 */
export function sanitizeLabel(label: string): string {
  const collapsed = label.replace(/[\s\p{Cc}]+/gu, ' ').trim()
  const points = Array.from(collapsed)
  if (points.length <= LABEL_MAX_CHARS) return collapsed
  return `${points.slice(0, LABEL_MAX_CHARS - 1).join('')}…`
}

/**
 * Render the one-line stub that replaces a folded unit. The full copy stays
 * visible earlier in history, so the stub points there rather than naming an id
 * (which would change as more duplicates arrive and churn the KV-cache prefix).
 * @param label - the unit's short label.
 * @param charsElided - payload code points removed.
 * @returns the stub text.
 */
export function renderFoldStub(label: string, charsElided: number): string {
  return `[folded: ${sanitizeLabel(label)} — identical content shown earlier; ${charsElided} chars elided]`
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
