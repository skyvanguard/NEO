/**
 * Basic replay-aware compaction backend.
 *
 * @module @neo/compaction-basic
 */

import { randomUUID } from 'node:crypto'
import { Context } from '@neo/cordis'
import z from '@neo/schemastery'
import { CompactionEngine, CompactionId, ManualCompactionError } from '@neo/compaction'
import type { CompactionResult, CompactionTrigger } from '@neo/compaction'
import type { TokenMeter } from '@neo/token-meter'
import type { Session } from '@neo/session'
import { CONTEXT_WINDOW_EXCEEDED_CODE, assertNever, errorChain } from '@neo/llm'
import type { LlmCallConfig } from '@neo/llm'
import type { Agent, PreStepDecision } from '@neo/agent'
import type { CommandId } from '@neo/commands/brand'
// Type-only: makes the optional sibling service available to `ctx.get()`.
import type {} from '@neo/compaction-tool-result-pruner'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
  TargetPressureConfigError,
} from './config.ts'
import {
  assertNoActiveCompaction,
  compactSurfaceRegion,
  inspectCompactionEntryState,
  isContextWindowOverflow,
  selectCompactableRange,
} from './region.ts'
import { compactionInstructionMessage, summarizeWithLlm } from './summarizer.ts'
import type { SummarizationInput, SummaryResult } from './summarizer.ts'
import type {
  BasicCompactionConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedTargetPolicy,
} from './types.ts'

export type {
  BasicCompactionConfig,
  CompactionPolicyConfig,
  ModelCompactPolicyConfig,
  ResolvedCompactSpec,
  ResolvedConfig,
  ResolvedRetention,
  ResolvedTargetPolicy,
} from './types.ts'

/** Bracket owner, stability rule, and replay options of one region transaction. */
type RegionTransactionOptions = Parameters<typeof compactSurfaceRegion>[5]

/** The region transaction's view of this service's dynamically dispatched summarizer. */
type RegionSummarize = (input: SummarizationInput, agent: Agent, signal?: AbortSignal) => Promise<SummaryResult>

/**
 * Share of the context window held back from the replayed region for the parts
 * of the summarization request that are not the region itself: the
 * conversation's own system prompt, its tool schemas, and the compaction
 * instruction appended after it.
 */
const SUMMARIZATION_OVERHEAD_RATIO = 0.1

/**
 * Ceiling on the replayed region so the summarization call fits the model
 * context alongside its own output budget and request overhead.
 * @param contextWindow - the routed model's combined request/response capacity.
 * @param outputTokens - the output cap reserved for the checkpoint.
 * @returns the region ceiling, or `undefined` when the two reservations leave nothing to bound.
 */
function summarizationRegionBudget(
  contextWindow: number,
  outputTokens: number,
): number | undefined {
  const budget = contextWindow
    - outputTokens
    - Math.ceil(contextWindow * SUMMARIZATION_OVERHEAD_RATIO)
  return budget > 0 ? budget : undefined
}

/** Resolve the exact provider/model durably routed for the latest request. */
function routedTarget(
  session: Session,
): Pick<LlmCallConfig, 'provider' | 'model'> | undefined {
  const config = session.requestHeader()?.config
  if (config === undefined || config.provider.length === 0 || config.model.length === 0) {
    return undefined
  }
  return { provider: config.provider, model: config.model }
}

/** Resolve the conversation target used to select an optional policy override. */
function conversationTarget(
  agent: Agent,
): Pick<LlmCallConfig, 'provider' | 'model'> | undefined {
  const routed = routedTarget(agent.session)
  if (routed !== undefined) return routed
  if (agent.options.provider === undefined || agent.options.provider.length === 0
    || agent.options.model === undefined || agent.options.model.length === 0) return undefined
  return { provider: agent.options.provider, model: agent.options.model }
}

const thresholdRatioSchema = z.number()
const retainRatioSchema = z.number()
const retainTokensSchema = z.number().step(1).min(0)
const summarizationProviderSchema = z.string()
const summarizationModelSchema = z.string()
const maxTokensSchema = z.number().step(1).min(1)
const compactionRetriesSchema = z.number().step(1).min(0)
const maxOverflowRetriesSchema = z.number().step(1).min(0)
const maxPressureFailuresSchema = z.number().step(1).min(1)
const checkpointGuidanceSchema = z.string()
const checkpointWordBudgetSchema = z.number().step(1).min(0)
const pruneHeadroomRatioSchema = z.number()
const replayRetainedTailSchema = z.boolean()

const modelPolicy: z<ModelCompactPolicyConfig> = z.object({
  provider: z.string().required(),
  model: z.string().required(),
  thresholdRatio: thresholdRatioSchema,
  retainRatio: retainRatioSchema,
  retainTokens: retainTokensSchema,
  summarizationProvider: summarizationProviderSchema,
  summarizationModel: summarizationModelSchema,
  maxTokens: maxTokensSchema,
  compactionRetries: compactionRetriesSchema,
  maxOverflowRetries: maxOverflowRetriesSchema,
  maxPressureFailures: maxPressureFailuresSchema,
  checkpointGuidance: checkpointGuidanceSchema,
  checkpointWordBudget: checkpointWordBudgetSchema,
  pruneHeadroomRatio: pruneHeadroomRatioSchema,
  replayRetainedTail: replayRetainedTailSchema,
})

/**
 * Dependency-light compaction backend using `ctx.tokenMeter` for pressure,
 * retention, cited source events, and summary-convergence pricing.
 *
 * `summarize()` is the sole subclass customization hook; the replay and durable
 * mutation strategy stays fixed so every pricing decision uses the singleton
 * token meter.
 */
export class BasicCompactionEngine extends CompactionEngine {
  static inject = ['llm', 'tokenMeter', 'sessions']

  static Config: z<BasicCompactionConfig> = z.object({
    thresholdRatio: thresholdRatioSchema,
    retainRatio: retainRatioSchema,
    retainTokens: retainTokensSchema,
    summarizationProvider: summarizationProviderSchema,
    summarizationModel: summarizationModelSchema,
    maxTokens: maxTokensSchema,
    compactionRetries: compactionRetriesSchema,
    maxOverflowRetries: maxOverflowRetriesSchema,
    maxPressureFailures: maxPressureFailuresSchema,
    checkpointGuidance: checkpointGuidanceSchema,
    checkpointWordBudget: checkpointWordBudgetSchema,
    pruneHeadroomRatio: pruneHeadroomRatioSchema,
    replayRetainedTail: replayRetainedTailSchema,
    modelPolicies: z.array(modelPolicy),
    auto: z.boolean(),
  })

  /** Resolved and validated compaction configuration. */
  readonly config: ResolvedConfig

  /**
   * Context capacity last resolved for a session's routed model, keyed by the
   * target it was resolved for. Overflow recovery and manual compaction read
   * it synchronously: awaiting model resolution inside the request-error
   * handler perturbs the loop's retry sequencing, and capacity for the routed
   * model is already known from the step-pressure path that runs every step.
   */
  private readonly resolvedContextWindows = new Map<string, number>()

  private readonly warnedPressureConfigTargets = new Set<string>()
  private readonly recordedSilentFailures = new WeakMap<Session, Set<string>>()
  private readonly overflowRetries = new WeakMap<Agent, number>()
  private readonly overflowAgents = new WeakMap<Session, Agent>()

  /**
   * Steps in a row whose pressure summary transaction failed, per
   * agent, with the routed target they were counted for. At the target's
   * `maxPressureFailures` the step boundary stops requesting summaries until
   * a compaction commits or the route changes. Held in memory, so it starts
   * over with the process.
   */
  private readonly pressureFailures = new WeakMap<Agent, { target: string; count: number }>()

  constructor(ctx: Context, config: BasicCompactionConfig = {}) {
    super(ctx)
    this.config = resolveConfig(config)
    if (this.config.auto) this._registerAutomaticCompaction()
  }

  /**
   * Register automatic between-step pressure and model-request overflow
   * recovery. `compactIfNeeded` stays dynamically dispatched so subclass
   * overrides are honored at event time.
   */
  private _registerAutomaticCompaction(): void {
    const { ctx } = this
    const logResult = (result: CompactionResult, trigger: string): void => {
      ctx.logger.info(
        `compaction (${trigger}): shadowed ${result.shadowedSeqs.length} surface nodes `
        + `(seqs ${result.shadowedRange.start}-${result.shadowedRange.end}, `
        + `~${result.shadowedTokenCount} tokens)`,
      )
    }

    ctx.on('agent/pre-step', async (
      { agent, signal },
      next,
    ): Promise<PreStepDecision> => {
      if (!signal.aborted) {
        const seqBefore = agent.session.seq
        try {
          const result = await this.compactIfNeeded(agent, 'pressure', signal)
          if (result !== null) logResult(result, 'step pressure')
        } catch (error: unknown) {
          if (error instanceof TargetPressureConfigError) {
            if (this.warnedPressureConfigTargets.has(error.targetKey)) return next()
            this.warnedPressureConfigTargets.add(error.targetKey)
          }
          const message = error instanceof Error ? error.message : String(error)
          ctx.logger.warn(`step compaction failed: ${message}; continuing the turn`)
          this.recordSilentFailure(agent.session, seqBefore, error, message, signal)
        }
      }
      return next()
    })

    ctx.on('agent/status', ({ agent, status }) => {
      if (status === 'idle') this.overflowRetries.delete(agent)
    })

    // A successful response starts a fresh overflow-recovery sequence even
    // when tool calls continue the same turn into another request.
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'assistant/message') return
      const agent = this.overflowAgents.get(session)
      if (agent !== undefined) this.overflowRetries.delete(agent)
    })

    ctx.on('agent/request-error', async (
      { agent, failure, signal },
      next,
    ) => {
      if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal.aborted) return next()
      this.overflowAgents.set(agent.session, agent)
      const target = routedTarget(agent.session)
      if (target === undefined) return next()
      const policy = resolveTargetPolicy(this.config, target)
      const retries = this.overflowRetries.get(agent) ?? 0
      if (retries >= policy.maxOverflowRetries) return next()

      const generation = agent.session.surface.replaceGeneration
      let result: CompactionResult | null
      try {
        result = await this.compactIfNeeded(agent, 'context-overflow', signal)
      } catch (recoveryError: unknown) {
        const message = recoveryError instanceof Error ? recoveryError.message : String(recoveryError)
        // A model-free prune can land before later summary work fails. That
        // durable reduction is sufficient retry proof; do not discard it just
        // because the optional second phase threw. Cancellation still wins.
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
        if (!signal.aborted && agent.session.surface.replaceGeneration > generation) {
          ctx.logger.warn(
            `context-overflow compaction failed after durable surface progress: ${message}; `
            + 'retrying from the replacement surface',
          )
          this.overflowRetries.set(agent, retries + 1)
          return { kind: 'retry' }
        }
        ctx.logger.warn(
          // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while recovery is awaited.
          `context-overflow compaction failed: ${message}; ${signal.aborted
            ? 'cancellation prevents retry'
            : 'preserving the original request error'}`,
        )
        return next()
      }
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- the signal can abort while compaction is awaited.
      if (signal.aborted
        || agent.session.surface.replaceGeneration <= generation) return next()
      if (result !== null) logResult(result, 'context overflow recovery')
      this.overflowRetries.set(agent, retries + 1)
      return { kind: 'retry' }
    })
  }

  /**
   * Summarize the replayed conversation region through a direct one-shot
   * `ctx.llm.stream()` call whose prefix reuses the conversation's own system
   * prompt, tools, and messages so the provider's KV cache is not invalidated.
   * Override this sole hook for a template or remote summarizer.
   * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
   * @param agent - supplies routed-model history, fallback model, and session id.
   * @param signal - optional cancellation forwarded to the adapter.
   * @returns safe text summary blocks and the exact auxiliary call envelope and output.
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const target = conversationTarget(agent)
    const config = target === undefined
      ? this.config
      : resolveTargetPolicy(this.config, target)
    return summarizeWithLlm(this.ctx, config, input, agent, signal)
  }

  /**
   * Make a pre-bracket pressure failure visible in the session. A failure
   * inside {@link compactRegion} already closes its own bracket with the
   * error; one raised before the bracket opened (no context capacity, model
   * resolution, metering) used to reach only the process log, so a session
   * whose compaction kept failing grew silently until the provider rejected
   * it. Recorded once per session and cause; skipped when the attempt itself
   * already appended events.
   * @param session - the session whose pre-step compaction failed.
   * @param seqBefore - the session seq observed before the attempt.
   * @param error - the failure.
   * @param message - its normalised message, used as the dedupe key.
   * @param signal - the step signal; an aborted attempt is not a failure worth recording.
   */
  private recordSilentFailure(session: Session, seqBefore: number, error: unknown, message: string, signal: AbortSignal): void {
    // Re-read after the await: the step may have been aborted mid-attempt.
    if (signal.aborted || session.seq !== seqBefore) return
    let recorded = this.recordedSilentFailures.get(session)
    if (recorded === undefined) {
      recorded = new Set()
      this.recordedSilentFailures.set(session, recorded)
    }
    if (recorded.has(message)) return
    // An unmatched compaction/start is the intentional busy signal of a
    // compaction that died mid-flight (it is also what raised this failure):
    // a bracket on top would trip the compaction invariant or hide the orphan
    // from the next entry check. Leave it as the visible trace it already is.
    const entryState = inspectCompactionEntryState(session.events)
    if (entryState.unmatchedCompactionStart !== undefined) return
    recorded.add(message)
    const lifecycle = {
      compactionId: CompactionId(randomUUID()),
      turn: entryState.openTurn,
    }
    session.append('compaction/start', lifecycle)
    session.append('compaction/end', { ...lifecycle, error: errorChain(error) })
  }

  /**
   * Compact for replayed step-boundary pressure or one provider-confirmed context
   * overflow. Both triggers price the latest durable routed request envelope;
   * overflow bypasses the normal threshold and retained-tail policy so it can
   * force one useful balanced reduction.
   *
   * Step pressure counts, per routed target, the steps in a row whose summary
   * transaction failed. After `maxPressureFailures` of them, or
   * after one failure because the summary request does not fit the context
   * window, a pressured step no longer requests a summary and resolves to
   * `null`, until a compaction commits through any entry point or the routed
   * target changes. A step whose checkpoint committed and still left pressure
   * at the threshold counts. A cancelled step and a failure before the
   * transaction starts do not, and a step that needed no summary neither
   * counts nor ends the run: only a committed compaction shows that a summary
   * can be written.
   * @param agent - agent whose latest durable routed request is measured.
   * @param trigger - normal step-boundary pressure or context-overflow recovery.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  override async compactIfNeeded(
    agent: Agent,
    trigger: CompactionTrigger,
    signal: AbortSignal,
  ): Promise<CompactionResult | null> {
    const target = routedTarget(agent.session)
    if (target === undefined) return null
    const policy = resolveTargetPolicy(this.config, target)
    const meter = this.ctx.tokenMeter
    switch (trigger) {
      case 'context-overflow':
        break
      case 'pressure':
        break
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        assertNever(trigger, 'compaction trigger')
    }

    // Pruning is optional so compaction-basic remains independently composable.
    // Overflow always qualifies; pressure first resolves the routed model's
    // capacity and checks its target-specific threshold.
    const prune = this.ctx.get('toolResultPruner')

    if (trigger === 'context-overflow') {
      if (prune !== undefined) prune.pruneSession(agent.session)
      // The provider just refused this surface outright, so the replay must be
      // bounded or the recovery call is rejected the same way. Overflow bypasses
      // the threshold, so the full measurement (with nodes) is needed here.
      const measurement = meter.measure(agent.session)
      const range = selectCompactableRange(
        agent.session,
        measurement,
        0,
        this.regionBudget(agent, policy.maxTokens),
      )
      if (range === null) return null
      return this.compactAutomaticRegion(range.start, range.end, agent, signal)
    }

    const targetKey = `${target.provider}/${target.model}`
    const recorded = this.pressureFailures.get(agent)
    // A count belongs to the route it was taken on: another route starts
    // over, and so does a later return to this one.
    if (recorded !== undefined && recorded.target !== targetKey) this.pressureFailures.delete(agent)
    return this.compactStepPressure(agent, policy, signal, recorded?.target === targetKey ? recorded.count : 0)
  }

  /**
   * Relieve step-boundary pressure on the routed model: the model-free pass
   * when it alone restores the configured headroom, otherwise a checkpoint
   * over the oldest compactable span.
   * @param agent - agent whose latest durable routed request is measured.
   * @param policy - merged policy of the routed target.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @param failures - failed summary steps already counted in a row for this agent on this target.
   * @returns the latest summary compaction result, or `null` when no summary ran.
   */
  private async compactStepPressure(
    agent: Agent,
    policy: ResolvedTargetPolicy,
    signal: AbortSignal,
    failures: number,
  ): Promise<CompactionResult | null> {
    const { target } = policy
    const meter = this.ctx.tokenMeter
    const prune = this.ctx.get('toolResultPruner')
    const context = (await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)).context
    assertNoActiveCompaction(agent.session, 'automatic pressure compaction')
    const targetKey = `${target.provider}/${target.model}`
    if (context === undefined) {
      throw new TargetPressureConfigError(
        targetKey,
        `compaction-basic: no context capacity for ${targetKey}; `
        + 'configure contextWindow on that adapter model',
      )
    }
    this.resolvedContextWindows.set(targetKey, context.contextWindow)
    const spec = resolveCompactSpec(policy, context.contextWindow)
    // Scalar gate first: the common under-threshold path never clones the surface.
    const pressure = meter.pressureTokens(agent.session)
    if (pressure < spec.thresholdTokens) return null

    // A replacement makes the provider re-read the request from the rewritten
    // node on, and the oldest over-budget result sets that cost for the whole
    // pass. So the model-free pass runs complete or not at all: only when it
    // alone restores the configured room below the threshold. Otherwise the
    // surface is summarized as it stands, which keeps the summarization
    // request aligned with the provider's prefix cache.
    if (prune !== undefined) {
      const relief = prune.previewSession(agent.session).tokensRemoved
      if (relief > 0 && pressure - relief < spec.thresholdTokens - spec.pruneHeadroomTokens) {
        prune.pruneSession(agent.session)
      }
    }
    // Materialize the full measurement (with nodes) only now that compaction is
    // actually going to run; its nodes drive summary-range selection below.
    let measurement = meter.measure(agent.session)
    if (measurement.totalTokens < spec.thresholdTokens) return null

    const regionCeiling = summarizationRegionBudget(spec.contextWindow, spec.maxTokens)
    let result: CompactionResult | null = null
    for (let attempt = 0; attempt <= spec.compactionRetries; attempt += 1) {
      const range = selectCompactableRange(
        agent.session,
        measurement,
        spec.retainTokens,
        regionCeiling,
      )
      if (range === null) {
        /* v8 ignore else -- concrete replacement preserves a compactable checkpoint; subclass hooks cannot mutate it. */
        if (result === null) {
          // Nothing can be summarized, so the model-free pass is the only
          // reduction left, whatever room it restores.
          if (prune !== undefined) prune.pruneSession(agent.session)
          return null
        }
        /* v8 ignore next -- paired with the defensive post-success branch above. */
        break
      }
      if (failures >= spec.maxPressureFailures) {
        // Repeated failures paused the summary request. The step is treated
        // as one whose summary failed, without spending the request: the
        // same model-free pass, under the same condition.
        if (!signal.aborted) this.pruneWhenItClears(agent, spec.thresholdTokens)
        return null
      }
      // Only the first request can extend what the provider last read: a
      // later attempt follows a checkpoint that already rewrote the head.
      const tailReplayBudget = attempt === 0 ? this.tailReplayBudget(spec) : undefined
      try {
        result = await this.compactAutomaticRegion(range.start, range.end, agent, signal, tailReplayBudget)
      } catch (error: unknown) {
        // Counted first, so that a pruning pass that throws cannot hide the failure.
        this.recordPressureFailure(agent, spec, failures, error, signal)
        // No checkpoint landed on the unpruned surface. The model-free pass
        // is the reduction left for this step when it alone clears the threshold.
        if (result === null && !signal.aborted) this.pruneWhenItClears(agent, spec.thresholdTokens)
        throw error
      }
      measurement = meter.measure(agent.session)
      if (measurement.totalTokens < spec.thresholdTokens) return result
      // The checkpoint just replaced the head of the request, so the provider
      // re-reads everything after it anyway: pruning the retained surface now
      // adds no re-read of its own, and is tried before another summary.
      if (prune !== undefined && prune.pruneSession(agent.session).pruned.length > 0) {
        measurement = meter.measure(agent.session)
        if (measurement.totalTokens < spec.thresholdTokens) return result
      }
    }

    const stillAbove = new Error(
      `compaction still above threshold after ${spec.compactionRetries + 1} compaction attempts `
      + `(${measurement.totalTokens} estimated tokens >= threshold ${spec.thresholdTokens})`,
    )
    this.recordPressureFailure(agent, spec, failures, stillAbove, signal)
    throw stillAbove
  }

  /**
   * Count one step whose summary transaction failed, and announce
   * the pause when this failure starts it. A cancelled step is not counted:
   * it says nothing about whether a summary can be written.
   * @param agent - agent whose step failed.
   * @param spec - the routed model's resolved compaction budgets.
   * @param failures - failures counted before this step.
   * @param error - what the step is about to throw.
   * @param signal - the step's cancellation signal.
   */
  private recordPressureFailure(
    agent: Agent,
    spec: ResolvedCompactSpec,
    failures: number,
    error: unknown,
    signal: AbortSignal,
  ): void {
    if (signal.aborted) return
    // The transaction already retried over smaller spans, so a summary
    // request that still does not fit will not fit at the next step.
    const tooLarge = isContextWindowOverflow(error)
    const count = tooLarge ? spec.maxPressureFailures : failures + 1
    this.pressureFailures.set(agent, { target: `${spec.target.provider}/${spec.target.model}`, count })
    if (count < spec.maxPressureFailures) return
    this.ctx.logger.warn(
      `step compaction is paused ${tooLarge
        ? 'because the summary request does not fit the context window'
        : `after ${count} consecutive failures`} `
      + 'until a compaction succeeds or the model changes',
    )
  }

  /**
   * Run the model-free pass for a step that gets no checkpoint, when the pass
   * alone clears the threshold. A pass that would leave pressure at or above
   * it is not run: every replacement makes the provider re-read the request
   * from the rewritten node on.
   * @param agent - agent whose session surface is pruned.
   * @param thresholdTokens - the routed model's pressure threshold.
   */
  private pruneWhenItClears(agent: Agent, thresholdTokens: number): void {
    const prune = this.ctx.get('toolResultPruner')
    if (prune === undefined) return
    const relief = prune.previewSession(agent.session).tokensRemoved
    if (this.ctx.tokenMeter.pressureTokens(agent.session) - relief < thresholdTokens) prune.pruneSession(agent.session)
  }

  /**
   * Run one region transaction. A committed checkpoint ends a pause of
   * step-boundary summary requests, whichever entry point wrote it.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, used by the summarizer.
   * @param options - bracket owner, stability rule, and replay options.
   * @param signal - optional summarization cancellation signal.
   * @returns the successful durable compaction result.
   */
  private async commitRegion(
    start: number,
    end: number,
    agent: Agent,
    options: RegionTransactionOptions,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    const result = await compactSurfaceRegion(
      this.regionDependencies(), agent.session, start, end, agent, options, signal,
    )
    this.pressureFailures.delete(agent)
    return result
  }

  /**
   * Compact an automatically selected head span. A summary request rejected
   * for exceeding the context window retries over a smaller balanced prefix,
   * because the token meter's estimate can undercount what the provider bills.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq of the selected span.
   * @param agent - owner of the target session, used by the summarizer.
   * @param signal - live turn cancellation signal forwarded to summarization.
   * @param tailReplayBudget - largest priced request that also replays the retained surface; absent replays the span alone.
   * @returns the successful durable compaction result over the summarized span.
   */
  private compactAutomaticRegion(
    start: number,
    end: number,
    agent: Agent,
    signal: AbortSignal,
    tailReplayBudget?: number,
  ): Promise<CompactionResult> {
    return this.commitRegion(
      start,
      end,
      agent,
      {
        owner: 'current-turn',
        stability: 'whole-surface',
        allowSmallerPrefix: true,
        ...tailReplayBudget === undefined ? {} : { tailReplayBudget },
      },
      signal,
    )
  }

  /**
   * Largest priced request whose summarization call can replay the retained
   * tail as well: the context window less the checkpoint's output cap and the
   * instruction appended after the replay. A summary routed to another
   * provider/model shares no cache with the conversation, so the tail would
   * only add input there.
   * @param spec - the routed model's resolved compaction budgets.
   * @returns the budget, or `undefined` when the span is replayed alone.
   */
  private tailReplayBudget(spec: ResolvedCompactSpec): number | undefined {
    const summarizedElsewhere = spec.summarizationProvider.length > 0
      && (spec.summarizationProvider !== spec.target.provider || spec.summarizationModel !== spec.target.model)
    if (!spec.replayRetainedTail || summarizedElsewhere) return undefined
    const instruction = compactionInstructionMessage({
      guidance: spec.checkpointGuidance,
      wordBudget: spec.checkpointWordBudget,
      retainedMessages: 1,
    })
    return spec.contextWindow - spec.maxTokens - this.ctx.tokenMeter.estimateMessage(instruction)
  }

  /**
   * Compact exactly one inclusive positional range from the agent-owned surface
   * using the effective token meter for all retention and shrink pricing.
   * @param start - inclusive first surface-node seq.
   * @param end - inclusive last surface-node seq.
   * @param agent - owner of the target session, used by the summarizer.
   * @param signal - optional summarization cancellation signal.
   * @returns the successful durable compaction result.
   */
  override async compactRegion(
    start: number,
    end: number,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<CompactionResult> {
    return this.commitRegion(
      start,
      end,
      agent,
      { owner: 'current-turn', stability: 'whole-surface' },
      signal,
    )
  }

  /**
   * Force one useful idle-session compaction below the pressure threshold, and
   * resolve only after its standalone marker pair is durably checkpointed.
   * @param agent - idle agent whose next-turn admission this call reserves.
   * @param signal - cancellation scoped to this compaction request.
   * @param sourceCommandId - initiating command identity for presentation correlation.
   * @returns the committed result, or `null` when no safe useful range exists.
   */
  override compactNow(
    agent: Agent,
    signal: AbortSignal,
    sourceCommandId?: CommandId,
  ): Promise<CompactionResult | null> {
    signal.throwIfAborted()
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const operationSignal = AbortSignal.any([agentSignal, signal])
        try {
          operationSignal.throwIfAborted()
          const range = selectCompactableRange(
            agent.session,
            this.ctx.tokenMeter.measure(agent.session),
            0,
            this.regionBudget(agent, this.config.maxTokens),
          )
          if (range === null) return null
          return await this.commitRegion(
            range.start,
            range.end,
            agent,
            {
              owner: null,
              stability: 'selected-span',
              allowSmallerPrefix: true,
              ...sourceCommandId === undefined ? {} : { sourceCommandId },
              flush: async () => {
                await this.ctx.sessions.flush(agent.session)
              },
            },
            operationSignal,
          )
        } catch (error: unknown) {
          if (agentSignal.aborted && operationSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError(
              'cancelled',
              'manual compaction was cancelled',
              { cause: error },
            )
          }
          operationSignal.throwIfAborted()
          throw error
        }
      })
    } catch (error: unknown) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /**
   * Resolve the replay ceiling for a trigger that has no spec of its own,
   * without awaiting: capacity comes from what the step-pressure path already
   * resolved for this target. An unresolved target leaves the region
   * unbounded — the long-standing behaviour — rather than blocking compaction.
   * @param agent - agent whose routed (else configured) model supplies capacity.
   * @param outputTokens - the output cap reserved for the checkpoint.
   * @returns the region ceiling, or `undefined` when capacity is unknown.
   */
  private regionBudget(agent: Agent, outputTokens: number): number | undefined {
    const target = conversationTarget(agent)
    if (target === undefined) return undefined
    // The session's own durable route metadata comes first: it survives a
    // restart, so the very first manual compaction of a resumed session is
    // bounded too — exactly when a session sitting at the ceiling asks to be
    // compacted by hand, and the pressure path has not run to fill the cache.
    const logged = agent.session.requestContext()
    const contextWindow = logged !== undefined
      && logged.provider === target.provider
      && logged.model === target.model
      && logged.contextWindow !== undefined
      ? logged.contextWindow
      : this.resolvedContextWindows.get(`${target.provider}/${target.model}`)
    return contextWindow === undefined
      ? undefined
      : summarizationRegionBudget(contextWindow, outputTokens)
  }

  /** Bind the effective token meter and dynamically dispatched summarizer hook. */
  private regionDependencies(): { meter: TokenMeter; summarize: RegionSummarize } {
    return {
      meter: this.ctx.tokenMeter,
      summarize: (input, owner, abort) => this.summarize(input, owner, abort),
    }
  }
}

export default BasicCompactionEngine
