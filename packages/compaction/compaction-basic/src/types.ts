/**
 * Configuration vocabulary for the replay-aware basic compaction backend.
 *
 * @module @neo/compaction-basic/types
 */

import type { LlmCallConfig } from '@neo/llm'

/** Policy fields shared by the default policy and exact model overrides. */
export interface CompactionPolicyConfig {
  /** Compact at this fraction of the model's context window. Defaults to `0.8`. */
  thresholdRatio?: number
  /** Recent context retained as a fraction of the model's window. Defaults to `0.16`. */
  retainRatio?: number
  /** Absolute recent-context budget; mutually exclusive with `retainRatio`. */
  retainTokens?: number
  /** Summary provider; set together with `summarizationModel`, or inherit the conversation target. */
  summarizationProvider?: string
  /** Summary model; set together with `summarizationProvider`, or inherit the conversation target. */
  summarizationModel?: string
  /** Provider generation cap for summarization. Defaults to `32768`. */
  maxTokens?: number
  /** Extra attempts after the first compaction when pressure remains above threshold. Defaults to `1`. */
  compactionRetries?: number
  /** Maximum retries after canonical context overflow; `0` disables recovery. Defaults to `1`. */
  maxOverflowRetries?: number
  /**
   * Consecutive steps on one routed model whose summary request failed before
   * steps stop requesting summaries. One failure because the summary request
   * does not fit the context window stops them at once. A compaction that
   * commits through any entry point, or a change of the routed model, resumes
   * them; a step that needs no summary neither counts nor ends the run.
   * Context-overflow recovery is a separate entry with its own
   * `maxOverflowRetries`. Positive integer; defaults to `3`.
   */
  maxPressureFailures?: number
  /**
   * Domain-specific preservation guidance appended to the compaction checkpoint
   * instruction, so a deployment can make the summary retain facts the generic
   * coding template does not prompt for (e.g. a pentest deployment preserving
   * target hosts, open ports/services, discovered credentials, confirmed
   * findings, and captured flags). Empty by default — the generic checkpoint is
   * unchanged. Set per deployment or per exact model via `modelPolicies`.
   */
  checkpointGuidance?: string
  /**
   * Words the checkpoint instruction asks the summary to stay within, a prior
   * checkpoint included. Each compaction otherwise carries the previous
   * checkpoint forward and adds to it, so in a long session the summary grows
   * toward `maxTokens` and gets cut short there. The instruction tells the
   * model to make room by condensing history and never the standing state
   * (the request, constraints, plan, pending jobs, current work, next step).
   * It is a request to the model: at the default, six rewrites of a long
   * span came out between 1.2 and 1.9 times the figure. `maxTokens` stays the
   * hard cap. `0` states no budget. Defaults to `4000`.
   */
  checkpointWordBudget?: number
  /**
   * Fraction of the context window a pressure-driven tool-result pruning pass
   * must leave free below the threshold. A pass that would leave less is not
   * run and the surface is summarized as it stands, because every replacement
   * makes the provider re-read the request from the rewritten node on. `0`
   * accepts any pass that clears the threshold; a ratio at or above
   * `thresholdRatio` never prunes ahead of a summary. The pass still runs
   * when no summary lands and it alone clears the threshold, and
   * context-overflow recovery always prunes. Defaults to `0.1`.
   */
  pruneHeadroomRatio?: number
  /**
   * Replay the retained tail after the summarized head span, so the
   * summarization request extends everything the provider last read and a
   * provider prefix cache serves all of it. Applied only when the routed
   * conversation model writes the summary and that request and its output cap
   * fit the context window. Defaults to `true`.
   */
  replayRetainedTail?: boolean
}

/** Exact provider/model override merged over the default compaction policy. */
export interface ModelCompactPolicyConfig extends CompactionPolicyConfig {
  /** Registered provider route to match. */
  provider: string
  /** Exact routed model id to match within `provider`. */
  model: string
}

/** Basic compaction configuration with an optional exact-target policy table. */
export interface BasicCompactionConfig extends CompactionPolicyConfig {
  /** Exact provider/model overrides; duplicate targets fail plugin load. */
  modelPolicies?: ModelCompactPolicyConfig[]
  /** Enable automatic step-boundary pressure and overflow-recovery listeners. Defaults to `true`. */
  auto?: boolean
}

/** Exactly one validated retention form. */
export type ResolvedRetention =
  | { readonly retainRatio: number; readonly retainTokens?: never }
  | { readonly retainRatio?: never; readonly retainTokens: number }

/** Validated policy fields shared before and after exact-target matching. */
interface ResolvedPolicyFields {
  readonly thresholdRatio: number
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly maxTokens: number
  readonly compactionRetries: number
  readonly maxOverflowRetries: number
  readonly maxPressureFailures: number
  readonly checkpointGuidance: string
  readonly checkpointWordBudget: number
  readonly pruneHeadroomRatio: number
  readonly replayRetainedTail: boolean
}

/** Validated immutable config whose target-specific defaults remain unresolved. */
export type ResolvedConfig = ResolvedPolicyFields & ResolvedRetention & {
  readonly modelPolicies: readonly Readonly<ModelCompactPolicyConfig>[]
  readonly auto: boolean
}

/** Fully merged policy for one routed conversation target, before capacity scaling. */
export type ResolvedTargetPolicy = ResolvedPolicyFields & ResolvedRetention & {
  readonly target: Pick<LlmCallConfig, 'provider' | 'model'>
}

/** One routed model's concrete pressure and retention budget. */
export type ResolvedCompactSpec = Omit<ResolvedTargetPolicy, 'retainRatio' | 'retainTokens'> & {
  readonly contextWindow: number
  readonly thresholdTokens: number
  readonly retainTokens: number
  /** Room below the threshold a pressure-driven pruning pass must restore. */
  readonly pruneHeadroomTokens: number
}
