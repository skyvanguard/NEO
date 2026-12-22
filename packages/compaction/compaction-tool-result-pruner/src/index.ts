/**
 * Replay-safe, model-free tool-result pruning service.
 *
 * @module @neo/compaction-tool-result-pruner
 */

import { Context, Service } from '@neo/cordis'
import z from '@neo/schemastery'
import { freezeMessage } from '@neo/llm'
import type { ContentBlock } from '@neo/llm'
import type { Session, SessionEvent, ToolResultMessage } from '@neo/session'
// Type-only: the `compaction/*` SessionEventMap merges (the shadow-price event).
import type {} from '@neo/compaction'
// Type-only: the `ctx.tokenMeter` Context merge for the declared injection.
import type {} from '@neo/token-meter'
import { codePointLength, DEFAULTS, PRUNE_MARKER, resolveConfig } from './config.ts'
import type {
  AgeMaskPolicy,
  PrunedEntry,
  PruneOptions,
  PrunePreview,
  PruneResult,
  ResolvedConfig,
  ToolResultPruneConfig,
} from './types.ts'

export { codePointLength, DEFAULTS, PRUNE_MARKER, resolveConfig } from './config.ts'
export type {
  AgeMaskPolicy,
  PrunedEntry,
  PruneOptions,
  PrunePreview,
  PruneResult,
  ResolvedConfig,
  ToolResultPruneConfig,
} from './types.ts'

declare module '@neo/cordis' {
  interface Context {
    toolResultPruner: ToolResultPruner
  }
}

interface SnapshotCandidate {
  readonly seq: number
  readonly event: SessionEvent<'tool/result'>
}

/** One over-budget tool result paired with the smaller message that would replace it. */
interface PlannedReplacement extends SnapshotCandidate {
  readonly message: ToolResultMessage
  readonly charsBefore: number
  readonly charsAfter: number
}

/** A validated age-mask: the recency count and the resolved tighter old budget. */
interface ResolvedAgeMask {
  readonly keepRecent: number
  readonly oldBudget: ResolvedConfig
}

/**
 * Validate an optional age-mask policy against the service budget, or
 * `undefined` when masking is off. `keepRecent` must be a non-negative integer.
 * Omitted `oldBudget` fields inherit the SERVICE budget (never the package
 * defaults), so a partial old budget can never end up laxer than the normal one
 * by accident; the resolved old threshold must still not exceed the service
 * threshold, because age-masking only ever tightens older results.
 * @param policy - caller-supplied age-mask policy, if any.
 * @param config - the service's resolved budget, inherited for omitted fields.
 * @returns the resolved mask, or `undefined` when no policy was given.
 */
function resolveAgeMask(
  policy: AgeMaskPolicy | undefined,
  config: ResolvedConfig,
): ResolvedAgeMask | undefined {
  if (policy === undefined) return undefined
  if (!Number.isInteger(policy.keepRecent) || policy.keepRecent < 0) {
    throw new Error(
      `PruneOptions.ageMask.keepRecent (${policy.keepRecent}) must be a non-negative integer`,
    )
  }
  const oldBudget = resolveConfig({
    thresholdChars: policy.oldBudget.thresholdChars ?? config.thresholdChars,
    headChars: policy.oldBudget.headChars ?? config.headChars,
    tailChars: policy.oldBudget.tailChars ?? config.tailChars,
  })
  if (oldBudget.thresholdChars > config.thresholdChars) {
    throw new Error(
      `PruneOptions.ageMask.oldBudget.thresholdChars (${oldBudget.thresholdChars}) must not exceed `
      + `the service thresholdChars (${config.thresholdChars}): an age mask only tightens older results`,
    )
  }
  return { keepRecent: policy.keepRecent, oldBudget }
}

/** Deterministic head/middle/tail pruning for current tool-result surface nodes. */
export class ToolResultPruner extends Service {
  // The token meter prices each shadowed node for its logged shadow-price
  // event, so pruning genuinely requires the pricing capability.
  static inject = ['tokenMeter']

  static Config: z<ToolResultPruneConfig> = z.object({
    thresholdChars: z.number().step(1).min(1).default(DEFAULTS.thresholdChars),
    headChars: z.number().step(1).min(0).default(DEFAULTS.headChars),
    tailChars: z.number().step(1).min(0).default(DEFAULTS.tailChars),
  })

  /** Resolved and immutable character budgets. */
  readonly config: ResolvedConfig

  constructor(ctx: Context, config: ToolResultPruneConfig = {}) {
    super(ctx, 'toolResultPruner')
    this.config = resolveConfig(config)
  }

  /**
   * Measure text content in Unicode code points; non-text blocks cost zero.
   * @param blocks - tool-result content to measure.
   * @returns total Unicode code points across text blocks.
   */
  measureContent(blocks: readonly ContentBlock[]): number {
    let chars = 0
    for (const block of blocks) {
      if (block.type === 'text') chars += codePointLength(block.text)
    }
    return chars
  }

  /**
   * Replace an over-budget text middle while retaining rich-block order.
   * Text slicing is by Unicode code point, not UTF-16 code unit, so a retained
   * boundary cannot split a surrogate pair. Grapheme clusters may still split.
   * @param blocks - original tool-result content.
   * @returns pruned content, or `null` when the text is within the service budget.
   */
  pruneContent(blocks: readonly ContentBlock[]): ContentBlock[] | null {
    return this.pruneToBudget(blocks, this.config)
  }

  /**
   * Prune `blocks` to an explicit character budget. Private so the public
   * service surface never exposes the internal {@link ResolvedConfig}; the
   * age-masking pass calls it with a budget tighter than the service config for
   * older results.
   * @param blocks - original tool-result content.
   * @param budget - the character budget to hold this content to.
   * @returns pruned content, or `null` when the text is within budget.
   */
  private pruneToBudget(blocks: readonly ContentBlock[], budget: ResolvedConfig): ContentBlock[] | null {
    const totalChars = this.measureContent(blocks)
    if (totalChars <= budget.thresholdChars) return null

    const removedStart = budget.headChars
    const removedEnd = totalChars - budget.tailChars
    const pruned: ContentBlock[] = []
    let consumed = 0
    let markerInserted = false

    for (const block of blocks) {
      if (block.type !== 'text') {
        pruned.push(block)
        continue
      }

      const points = Array.from(block.text)
      const blockStart = consumed
      const blockEnd = blockStart + points.length
      const headEnd = Math.min(points.length, Math.max(0, removedStart - blockStart))
      const tailStart = Math.min(points.length, Math.max(0, removedEnd - blockStart))
      const intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart
      const marker = intersectsRemoved && !markerInserted ? PRUNE_MARKER : ''
      if (marker.length > 0) markerInserted = true
      const text = points.slice(0, headEnd).join('')
        + marker
        + points.slice(tailStart).join('')
      if (text.length > 0) pruned.push({ ...block, text })
      consumed = blockEnd
    }

    /* v8 ignore next -- totalChars > threshold and valid budgets guarantee a removed text span. */
    if (!markerInserted) throw new Error('tool-result prune: failed to locate the removed text span')
    const charsAfter = this.measureContent(pruned)
    /* v8 ignore next -- config validation fixes the emitted head + marker + tail budget. */
    if (charsAfter > budget.thresholdChars || charsAfter >= totalChars) {
      throw new Error('tool-result prune: replacement must be smaller and within threshold')
    }
    return pruned
  }

  /**
   * Plan the replacement of every over-budget tool result on the current
   * surface, oldest first. The candidate list is fixed before the first
   * replacement is yielded, so a caller that appends between iterations still
   * walks the surface as it was when iteration began.
   * @param session - session whose current surface is read.
   * @param ageMask - optional tighter budget for all but the newest results.
   * @yields each over-budget result with its replacement message and sizes.
   */
  private * plan(session: Session, ageMask: AgeMaskPolicy | undefined): Generator<PlannedReplacement> {
    const candidates: SnapshotCandidate[] = []
    for (const seq of [...session.surface.nodes]) {
      const event = session.events[seq]
      /* v8 ignore next -- surface seqs are validated contiguous log references. */
      if (event?.type === 'tool/result') candidates.push({ seq, event })
    }

    // Age-masking resolves one tighter budget and the cutoff index below which
    // candidates (oldest first in surface order) are "old". Absent, every
    // candidate uses the single service budget, leaving the pass unchanged.
    const age = resolveAgeMask(ageMask, this.config)
    const oldBefore = age === undefined ? 0 : Math.max(0, candidates.length - age.keepRecent)

    for (const [index, { seq, event }] of candidates.entries()) {
      const result = event.data.message.content[0]
      const budget = age !== undefined && index < oldBefore ? age.oldBudget : this.config
      const content = this.pruneToBudget(result.content, budget)
      if (content === null) continue
      yield {
        seq,
        event,
        message: freezeMessage<ToolResultMessage>({
          ...event.data.message,
          content: [{
            ...result,
            content,
          }] as [typeof result],
        }),
        charsBefore: this.measureContent(result.content),
        charsAfter: this.measureContent(content),
      }
    }
  }

  /**
   * Size what {@link pruneSession} would remove from the current surface
   * without appending anything, so a caller can decide whether a pass is worth
   * the cached request prefix it breaks. The token figure is the amount by
   * which the injected token meter's request pressure drops after the pass.
   * @param session - session whose current surface is read.
   * @param options - the `ageMask` the pass would run with, if any.
   * @returns the number of replacements and their character and token savings.
   */
  previewSession(session: Session, options: Pick<PruneOptions, 'ageMask'> = {}): PrunePreview {
    const meter = this.ctx.tokenMeter
    let replacements = 0
    let charsRemoved = 0
    let tokensRemoved = 0
    for (const planned of this.plan(session, options.ageMask)) {
      replacements += 1
      charsRemoved += planned.charsBefore - planned.charsAfter
      tokensRemoved += meter.estimateMessage(planned.event.data.message) - meter.estimateMessage(planned.message)
    }
    return { replacements, charsRemoved, tokensRemoved }
  }

  /**
   * Prune every over-budget tool result from one stable current-surface snapshot.
   * Each replacement preserves the complete event data except for `content`,
   * cites the shadowed node so replay can recover the replacement input, and is
   * immediately preceded by a `compaction/prune` shadow-price event pricing the
   * shadowed node through the injected token meter, so pure consumers can
   * subtract it without per-node state.
   * @param session - session whose current surface is rewritten.
   * @param options - optional `relieved` check consulted after each landed
   *   replacement; the pass stops at the first `true`.
   * @returns landed replacements and aggregate Unicode-code-point savings.
   * @throws when the session rejects a replacement; replacements committed
   * earlier in the pass remain durable.
   */
  pruneSession(session: Session, options: PruneOptions = {}): PruneResult {
    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const { seq, event, message, charsBefore, charsAfter } of this.plan(session, options.ageMask)) {
      // Shadow-price protocol: the metering event and its replacement are
      // appended synchronously adjacent, so pure consumers subtract the
      // shadowed node's heuristic price without retaining per-node state.
      session.append('compaction/prune', {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount: this.ctx.tokenMeter.estimateMessage(event.data.message),
      })
      const replacement = session.append('tool/result', {
        ...event.data,
        message,
      }, {
        surfaceOp: { op: 'replace', start: seq, end: seq },
        sourceEventSeqs: [seq],
      })
      pruned.push({
        originalSeq: seq,
        replacementSeq: replacement.seq,
        callId: event.data.message.source.callId,
        charsBefore,
        charsAfter,
      })
      charsRemoved += charsBefore - charsAfter
      if (options.relieved?.() === true) break
    }
    return { pruned, charsRemoved }
  }
}

export default ToolResultPruner
