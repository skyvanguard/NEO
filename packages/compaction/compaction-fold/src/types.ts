/** Reversible inter-turn fold types (ReFold Phase 1: pure core). */

/**
 * A model-visible unit that may be folded once a later, identical unit
 * supersedes it. The caller maps each foldable surface node (typically a
 * tool result or an assistant turn) to one of these.
 */
export interface FoldableUnit {
  /** Stable identity within the history (a surface-node seq or a message id). */
  readonly id: string
  /**
   * Content-identity key. Units that share a key hold the same payload, so an
   * earlier one is redundant once a later one repeats it. `undefined` never folds.
   */
  readonly foldKey?: string
  /** Code-point size of the foldable payload. */
  readonly chars: number
  /** Short human label used in the stub, e.g. a tool name or a file path. */
  readonly label: string
}

/** One input unit after a fold pass: either kept in full or replaced by a stub. */
export interface FoldedUnit {
  /** The input unit's id. */
  readonly id: string
  /** `true` when replaced by a stub; `false` when kept in full. */
  readonly folded: boolean
  /** Stub text when folded; the empty string otherwise. */
  readonly stub: string
  /** The id of the later identical unit kept in full. Present only when folded. */
  readonly supersededBy?: string
  /** Code points of payload elided by this fold (0 when not folded). */
  readonly charsSaved: number
}

/** Outcome of one reversible fold pass, one entry per input unit in input order. */
export interface FoldResult {
  /** Per-unit fold decisions, in input order. */
  readonly units: readonly FoldedUnit[]
  /** Total payload code points elided across all folds in this pass. */
  readonly charsSaved: number
  /** The ids folded in this pass, in input order. */
  readonly foldedIds: readonly string[]
}

/** Raw plugin/caller configuration for a fold pass. */
export interface FoldConfig {
  /** Only fold payloads at least this many code points. Defaults to `2048`. */
  minChars?: number
}

/** Validated, immutable fold configuration. */
export interface ResolvedFoldConfig {
  readonly minChars: number
}
