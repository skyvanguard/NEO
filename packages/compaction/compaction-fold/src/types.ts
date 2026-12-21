/** Types for the reversible inter-turn fold core (ReFold Phase 1). */

/**
 * A unit of model-visible content that may be folded when a later turn repeats
 * it. Preconditions the caller owns: `id` is unique across the input (it is the
 * stable identity of this one occurrence); `foldKey`, when present, is non-empty
 * (an empty key would group unrelated payloads and is treated as ineligible);
 * and `foldKey` must be derived from the currently model-visible content, not
 * the durable record, so the stub's "shown earlier" claim stays true even after
 * another reducer (such as the tool-result pruner) has trimmed a copy.
 */
export interface FoldableUnit {
  /** Stable identity of this occurrence; unique within the input. */
  readonly id: string
  /** Content-identity key: equal keys mean identical payloads. Non-empty to fold. */
  readonly foldKey?: string
  /** Payload size in Unicode code points. */
  readonly chars: number
  /** Short human label surfaced in the stub (sanitized and truncated on render). */
  readonly label: string
}

/** A unit kept in full. */
export interface KeptUnit {
  readonly id: string
  readonly folded: false
}

/** A unit folded to a stub because an earlier identical unit is its canonical copy. */
export interface FoldedUnit {
  readonly id: string
  readonly folded: true
  /** One-line stub shown in place of the payload. */
  readonly stub: string
  /** Id of the earlier, full occurrence this unit duplicates. */
  readonly canonicalId: string
  /** Net code points saved: the elided payload minus the stub that replaces it. */
  readonly charsSaved: number
}

/** The fold decision for one input unit. */
export type FoldDecision = KeptUnit | FoldedUnit

/** The per-unit decisions plus the aggregate savings. */
export interface FoldResult {
  readonly units: readonly FoldDecision[]
  readonly charsSaved: number
  readonly foldedIds: readonly string[]
}

/** Raw fold configuration. */
export interface FoldConfig {
  readonly minChars?: number
}

/** Resolved, validated fold configuration. */
export interface ResolvedFoldConfig {
  readonly minChars: number
}
