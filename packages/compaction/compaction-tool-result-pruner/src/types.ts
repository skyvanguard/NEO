import type { CallId } from '@neo/llm'

/** Character-budget policy for deterministic tool-result pruning. */
export interface ToolResultPruneConfig {
  /** Prune when total text exceeds this many Unicode code points. Defaults to `8192`. */
  thresholdChars?: number
  /** Maximum leading Unicode code points retained. Defaults to `4096`. */
  headChars?: number
  /** Maximum trailing Unicode code points retained. Defaults to `1024`. */
  tailChars?: number
}

/** Validated, detached, deeply immutable pruning configuration. */
export interface ResolvedConfig {
  readonly thresholdChars: number
  readonly headChars: number
  readonly tailChars: number
}

/** Cited source event and size accounting for one landed surface replacement. */
export interface PrunedEntry {
  /** Full-fidelity tool-result event shadowed by the replacement. */
  readonly originalSeq: number
  /** Newly appended pruned tool-result event. */
  readonly replacementSeq: number
  /** Tool call shared by the original and replacement. */
  readonly callId: CallId
  /** Original text size in Unicode code points. */
  readonly charsBefore: number
  /** Replacement text size in Unicode code points. */
  readonly charsAfter: number
}

/**
 * Age-aware masking policy: the newest `keepRecent` tool results keep the
 * service's normal budget, while every older one is held to the tighter
 * `oldBudget`. This implements the observation-masking result (old observations
 * cost the most and matter the least) but it rewrites early surface nodes, which
 * breaks the cached request prefix from the oldest masked node on — so it is a
 * caller-driven, pressure-time option, never the default.
 */
export interface AgeMaskPolicy {
  /** Most-recent tool results exempt from the tighter budget. Non-negative integer. */
  readonly keepRecent: number
  /** Tighter budget for older tool results, validated exactly like the service config. */
  readonly oldBudget: ToolResultPruneConfig
}

/** Caller-side controls for one pruning pass. */
export interface PruneOptions {
  /**
   * Consulted after each landed replacement; `true` ends the pass early. Each
   * replacement rewrites a surface node and so breaks the cached request
   * prefix from that node on: a pressure-driven caller should not rewrite
   * more than its budget demands.
   */
  readonly relieved?: () => boolean
  /**
   * When set, older tool results are masked more aggressively than recent ones.
   * Absent (the default) leaves every result on the service's single budget, so
   * the pass is byte-for-byte what it was without this option.
   */
  readonly ageMask?: AgeMaskPolicy
}

/** What one whole-surface pruning pass would remove, measured without appending anything. */
export interface PrunePreview {
  /** Tool results the pass would replace. */
  readonly replacements: number
  /** Total Unicode code points the replacements would remove. */
  readonly charsRemoved: number
  /** Drop in the token meter's request pressure once every replacement landed. */
  readonly tokensRemoved: number
}

/** Aggregate outcome of one stable-surface pruning pass. */
export interface PruneResult {
  /** Replacements in the snapshotted surface order. */
  readonly pruned: readonly PrunedEntry[]
  /** Total Unicode code points removed across replacements. */
  readonly charsRemoved: number
}
