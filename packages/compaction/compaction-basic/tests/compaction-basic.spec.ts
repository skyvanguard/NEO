import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { Context } from '@neo/cordis'
import { AttachmentId } from '@neo/attachment'
import BasicCompactionEngine from '@neo/compaction-basic'
import type { BasicCompactionConfig } from '@neo/compaction-basic'
import { selectCompactableRange } from '@neo/compaction-basic/src/region.ts'
import { compactionInstruction, frameSummary } from '@neo/compaction-basic/src/summarizer.ts'
import type { SummarizationInput, SummaryResult } from '@neo/compaction-basic/src/summarizer.ts'
import { CompactionId, toolPairingBalancedAfter, toolPairingBalancedBefore } from '@neo/compaction'
import {
  resolveCompactSpec,
  resolveConfig,
  resolveTargetPolicy,
} from '@neo/compaction-basic/src/config.ts'
import type { CompactionResult } from '@neo/compaction'
import LlmRuntime, { createUserMessage, CallId, CONTEXT_WINDOW_EXCEEDED_CODE, createToolResultMessage, LlmAdapter , createMessage } from '@neo/llm'
import type {
  ContentBlock,
  GenerateOptions,
  LlmFailure,
  LlmResolvedModelInfo,
  Message,
  StreamChunk,
  TokenUsage,
} from '@neo/llm'
import SessionStore, { Session, SessionId } from '@neo/session'
import TokenMeter from '@neo/token-meter'
import { agentEvents, type Agent, type RequestErrorAction } from '@neo/agent'
import ToolResultPruner from '@neo/compaction-tool-result-pruner'

const SIGNAL = new AbortController().signal
const MODEL = 'test-model'

class ContextAdapter extends LlmAdapter {
  constructor(private readonly contextWindow: number) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      context: { contextWindow: this.contextWindow },
    })
  }

  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

class RoutedContextAdapter extends LlmAdapter {
  constructor(private readonly windows: Readonly<Record<string, number>>) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const contextWindow = this.windows[provider]
    return Promise.resolve({
      provider,
      id: model,
      name: model,
      ...contextWindow === undefined ? {} : { context: { contextWindow } },
    })
  }

  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function createContext(contextWindow = 1_000): Context {
  const ctx = new Context()
  void new LlmRuntime(ctx)
  void new TokenMeter(ctx)
  ctx.llm.registerAdapter([MODEL, 'actual', 'unlisted-provider'], new ContextAdapter(contextWindow))
  return ctx
}

function agent(session: Session, model?: string): Agent {
  return {
    session,
    options: model === undefined ? {} : { provider: model, model },
  } as Agent
}

/** Flatten every text fragment the summarizer received, recursing tool-result blocks. */
function summarizedText(input: SummarizationInput): string {
  const collect = (blocks: readonly ContentBlock[]): string =>
    blocks.map(block =>
      block.type === 'text' ? block.text
        : block.type === 'tool-result' ? collect(block.content)
          : '').join('\n')
  return input.messages.map(message => collect(message.content)).join('\n')
}

/** Tokens one meter snapshot prices for the surface up to and including `end`. */
function regionTokens(priced: { readonly nodes: readonly { seq: number; tokens: number }[] }, end: number): number {
  return priced.nodes
    .filter(node => node.seq <= end)
    .reduce((sum, node) => sum + node.tokens, 0)
}

/** A minimal replayed prefix carrying one user message of the given text. */
function promptInput(text: string): SummarizationInput {
  return { messages: [createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'plugin', plugin: 'test' },
  })] }
}

/** Closed two-message turns followed by one open turn for durable compaction events. */
function conversation(turns = 4, text = 'fixture '.repeat(40).trim()): Session {
  const session = Session.create(SessionId(`conversation-${turns}`))
  for (let turn = 1; turn <= turns; turn += 1) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `${text} user ${turn}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      session.append('request/header', {
        header: { config: { provider: MODEL, model: MODEL } },
        reason: 'initial',
      })
    }
    session.append('assistant/message', {
      turn,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: `${text} assistant ${turn}` }],
        source: {
          kind: 'model',
          ...{ provider: MODEL, model: MODEL },
        },
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  session.append('turn/start', {
    turn: turns + 1,
  })
  return session
}

function toolConversation(): Session {
  const session = Session.create(SessionId('tools'))
  for (let turn = 1; turn <= 3; turn += 1) {
    const callId = CallId(`call-${turn}`)
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `request ${turn} `.repeat(300) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      session.append('request/header', {
        header: { config: { provider: MODEL, model: MODEL } },
        reason: 'initial',
      })
    }
    session.append('assistant/message', {
      turn,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [
          { type: 'text', text: `calling ${turn} `.repeat(300) },
          { type: 'tool-call', id: callId, name: 'read', arguments: '{}' },
        ],
        source: {
          kind: 'model',
          ...{ provider: MODEL, model: MODEL },
        },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn, step: 1, callId, name: 'read', arguments: '{}' })
    session.append('tool/result', {
      turn,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: `result ${turn} `.repeat(300) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  session.append('turn/start', { turn: 4 })
  return session
}

/** One closed routed tool step followed by an open turn for rewrite events. */
function oversizedToolResult(chars = 3_000, withCompactablePrompt = false): Session {
  const session = Session.create(SessionId(`oversized-tool-${chars}`))
  const callId = CallId('oversized')
  session.append('turn/start', { turn: 1 })
  if (withCompactablePrompt) {
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'older history '.repeat(200) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
  }
  session.append('step/start', { turn: 1, step: 1 })
  session.append('request/header', {
    header: { config: { provider: MODEL, model: MODEL } },
    reason: 'initial',
  })
  session.append('assistant/message', {
    turn: 1,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: '{}' }],
      source: {
        kind: 'model',
        ...{ provider: MODEL, model: MODEL },
      },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn: 1, step: 1, callId, name: 'bash', arguments: '{}' })
  session.append('tool/result', {
    turn: 1,
    step: 1,
    message: createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'X'.repeat(chars) }],
      isError: false,
    }),
    meta: { presentation: 'preserved' },
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  session.append('turn/start', { turn: 2 })
  return session
}

class TestCompactionEngine extends BasicCompactionEngine {
  summary: ContentBlock[] = [{ type: 'text', text: 'small checkpoint' }]
  rawOutput: ContentBlock[] | undefined
  usage: TokenUsage | undefined
  summaryProvider = 'summary-provider'
  summaryModel = 'summary-model'
  error: unknown
  mutateDuringSummary: (() => void) | undefined
  /** Condense the region alone, like a summarizer written before the retained replay existed. */
  ignoreRetained = false
  calls: Array<{ input: SummarizationInput; signal: AbortSignal | undefined }> = []

  override async summarize(
    input: SummarizationInput,
    _agent: Agent,
    signal?: AbortSignal,
  ): Promise<{
    summary: ContentBlock[]
    rawOutput?: ContentBlock[]
    provider: string
    model: string
    maxTokens?: number
    usage?: TokenUsage
    retainedSent?: true
  }> {
    this.calls.push({ input, signal })
    this.mutateDuringSummary?.()
    if (this.error !== undefined) throw this.error
    return {
      summary: this.summary,
      ...this.rawOutput === undefined ? {} : { rawOutput: this.rawOutput },
      provider: this.summaryProvider,
      model: this.summaryModel,
      maxTokens: 123,
      ...this.usage === undefined ? {} : { usage: this.usage },
      ...input.retained === undefined || this.ignoreRetained ? {} : { retainedSent: true as const },
    }
  }
}

function service(
  config: BasicCompactionConfig = { auto: false },
  ctx = createContext(),
): TestCompactionEngine {
  return new TestCompactionEngine(ctx, config)
}

async function compactIfNeeded(
  compact: BasicCompactionEngine,
  session: Session,
  trigger: 'pressure' | 'context-overflow' = 'pressure',
  model: string | undefined = MODEL,
): Promise<CompactionResult | null> {
  return compact.compactIfNeeded(agent(session, model), trigger, SIGNAL)
}

describe('compact configuration and defaults', () => {
  it('uses low-friction service-wide defaults', () => {
    const resolved = resolveConfig({})

    expect(resolved).toEqual({
      thresholdRatio: 0.8,
      retainRatio: 0.16,
      summarizationProvider: '',
      summarizationModel: '',
      maxTokens: 32_768,
      compactionRetries: 1,
      maxOverflowRetries: 1,
      maxPressureFailures: 3,
      checkpointGuidance: '',
      checkpointWordBudget: 4_000,
      pruneHeadroomRatio: 0.1,
      replayRetainedTail: true,
      modelPolicies: [],
      auto: true,
    })
    expect(Object.isFrozen(resolved)).toBe(true)
  })

  it('scales the pruning headroom per model and lets an exact model override both cache policies', () => {
    const config = resolveConfig({
      pruneHeadroomRatio: 0.25,
      modelPolicies: [{ provider: 'p', model: 'm', pruneHeadroomRatio: 0, replayRetainedTail: false }],
    })
    expect(resolveCompactSpec(resolveTargetPolicy(config, { provider: 'p', model: 'other' }), 1_001))
      .toMatchObject({ pruneHeadroomRatio: 0.25, pruneHeadroomTokens: 250, replayRetainedTail: true })
    expect(resolveCompactSpec(resolveTargetPolicy(config, { provider: 'p', model: 'm' }), 1_001))
      .toMatchObject({ pruneHeadroomRatio: 0, pruneHeadroomTokens: 0, replayRetainedTail: false })
  })

  it('tells the summarizer which replayed messages stay, after any domain guidance', () => {
    const base = compactionInstruction({ guidance: '', wordBudget: 0 })
    expect(compactionInstruction({ guidance: '', wordBudget: 0, retainedMessages: 0 })).toBe(base)

    const retained = compactionInstruction({ guidance: '', wordBudget: 0, retainedMessages: 7 })
    expect(retained.startsWith(base)).toBe(true)
    expect(retained).toContain('The most recent messages above (7 in total) stay in the conversation verbatim')

    const both = compactionInstruction({ guidance: 'Preserve target hosts.', wordBudget: 0, retainedMessages: 2 })
    expect(both.indexOf('Preserve target hosts.')).toBeLessThan(both.indexOf('(2 in total)'))
  })

  it('states the length budget as the last rule of the template, ahead of guidance and the retained note', () => {
    const base = compactionInstruction({ guidance: '', wordBudget: 0 })
    expect(base).not.toContain('Length budget')

    const budgeted = compactionInstruction({ guidance: '', wordBudget: 2_500 })
    // Each of the four history sections gets its own cap, 15% of the budget...
    expect(budgeted.startsWith(
      `${base}\n- Length budget: about 2500 words for the whole checkpoint, and at most 375 words for any one of `
      + 'Key Technical Concepts, Files and Code, Errors and Fixes, and Critical Context.',
    )).toBe(true)
    expect(budgeted).toContain(
      'A prior checkpoint counts against the same budget: rewrite it, do not append to it. In those four sections keep only',
    )
    // ...a rejected approach is condensed but never dropped, or the resumed model retries it...
    expect(budgeted).toContain('Rejected Approaches and Dead Ends keeps every entry, each cut to one line.')
    // ...and the standing state a resumed model acts on never gives way.
    expect(budgeted).toContain(
      'Never shorten Primary Request and Intent, Constraints and Prohibitions, Plan and TODO State, Pending Jobs, Current Work, or Next Step to make room.',
    )
    // The per-section cap is rounded to whole words and never reaches zero.
    expect(compactionInstruction({ guidance: '', wordBudget: 2_750 })).toContain('at most 413 words for any one of')
    expect(compactionInstruction({ guidance: '', wordBudget: 1 })).toContain('at most 1 words for any one of')

    const full = compactionInstruction({ guidance: 'Preserve target hosts.', wordBudget: 2_500, retainedMessages: 2 })
    expect(full.startsWith(budgeted)).toBe(true)
    expect(full.indexOf('Length budget')).toBeLessThan(full.indexOf('Domain-specific preservation'))
    expect(full.indexOf('Domain-specific preservation')).toBeLessThan(full.indexOf('(2 in total)'))
    // Under a budget the guidance says its facts are not what gives way; without one it reads as before.
    expect(full).toContain('never drop them when merging a prior checkpoint or to meet the length budget:\nPreserve target hosts.')
    expect(compactionInstruction({ guidance: 'Preserve target hosts.', wordBudget: 0 }))
      .toContain('never drop them when merging a prior checkpoint:\nPreserve target hosts.')
  })

  it('carries checkpointWordBudget through defaults, exact-model overrides, and the resolved spec', () => {
    const config = resolveConfig({
      checkpointWordBudget: 6_000,
      modelPolicies: [{ provider: 'p', model: 'm', checkpointWordBudget: 0 }],
    })
    expect(resolveTargetPolicy(config, { provider: 'p', model: 'other' }).checkpointWordBudget).toBe(6_000)
    // An exact model can state no budget at all, even over a service-wide one.
    const unbounded = resolveTargetPolicy(config, { provider: 'p', model: 'm' })
    expect(unbounded.checkpointWordBudget).toBe(0)
    expect(resolveCompactSpec(unbounded, 1_000).checkpointWordBudget).toBe(0)

    // And the reverse: no budget service-wide, one for an exact model.
    const reverse = resolveConfig({
      checkpointWordBudget: 0,
      modelPolicies: [{ provider: 'p', model: 'm', checkpointWordBudget: 3_000 }],
    })
    expect(resolveTargetPolicy(reverse, { provider: 'p', model: 'other' }).checkpointWordBudget).toBe(0)
    expect(resolveTargetPolicy(reverse, { provider: 'p', model: 'm' }).checkpointWordBudget).toBe(3_000)
  })

  it('carries maxPressureFailures through defaults, exact-model overrides, and the resolved spec', () => {
    const config = resolveConfig({
      maxPressureFailures: 5,
      modelPolicies: [{ provider: 'p', model: 'm', maxPressureFailures: 1 }],
    })
    expect(resolveTargetPolicy(config, { provider: 'p', model: 'other' }).maxPressureFailures).toBe(5)
    const exact = resolveTargetPolicy(config, { provider: 'p', model: 'm' })
    expect(exact.maxPressureFailures).toBe(1)
    expect(resolveCompactSpec(exact, 1_000).maxPressureFailures).toBe(1)
  })

  it('carries checkpointGuidance through defaults and exact-model overrides', () => {
    expect(resolveConfig({}).checkpointGuidance).toBe('')
    const config = resolveConfig({
      checkpointGuidance: 'Preserve target hosts and credentials.',
      modelPolicies: [{
        provider: 'p',
        model: 'm',
        checkpointGuidance: 'Preserve confirmed findings and captured flags.',
      }],
    })
    // The default guidance applies to an unlisted target...
    expect(resolveTargetPolicy(config, { provider: 'p', model: 'other' }).checkpointGuidance)
      .toBe('Preserve target hosts and credentials.')
    // ...while an exact model override shadows it.
    expect(resolveTargetPolicy(config, { provider: 'p', model: 'm' }).checkpointGuidance)
      .toBe('Preserve confirmed findings and captured flags.')
  })

  it('appends domain guidance to the checkpoint instruction only when configured', () => {
    const base = compactionInstruction({ guidance: '', wordBudget: 0 })
    expect(base).toContain('## Primary Request and Intent')
    expect(base).not.toContain('Domain-specific preservation')
    expect(compactionInstruction({ guidance: '   ', wordBudget: 0 })).toBe(base)

    const extended = compactionInstruction({
      guidance: 'Preserve target hosts, open ports, and discovered credentials.',
      wordBudget: 0,
    })
    expect(extended.startsWith(base)).toBe(true)
    expect(extended).toContain('Domain-specific preservation')
    expect(extended).toContain('Preserve target hosts, open ports, and discovered credentials.')
  })

  it('carries the conversation-only state sections that compaction otherwise drops', () => {
    const base = compactionInstruction({ guidance: '', wordBudget: 0 })
    for (const section of [
      '## Constraints and Prohibitions',
      '## Rejected Approaches and Dead Ends',
      '## Plan and TODO State',
    ]) expect(base).toContain(section)
    // The latest decision and the actions that carried it out must stay together.
    expect(base).toContain('must travel together')
    // Merging a prior checkpoint must not silently drop a standing "do not".
    expect(base).toContain('Never drop a constraint, prohibition, rejected approach, or plan item when merging')
  })

  it('resolves threshold and retention overrides independently', () => {
    const thresholdOnly = resolveConfig({
      thresholdRatio: 0.5,
    })
    expect(thresholdOnly).toMatchObject({
      thresholdRatio: 0.5,
      retainRatio: 0.16,
    })

    const retentionOnly = resolveConfig({
      retainTokens: 70,
    })
    expect(retentionOnly).toMatchObject({
      thresholdRatio: 0.8,
      retainTokens: 70,
    })
    expect(retentionOnly).not.toHaveProperty('retainRatio')
  })

  it('merges exact provider/model policy overrides and scales ratios per model', () => {
    const config = resolveConfig({
      thresholdRatio: 0.8,
      retainRatio: 0.1,
      modelPolicies: [{
        provider: 'small-provider',
        model: 'shared-id',
        thresholdRatio: 0.5,
        retainTokens: 120,
      }],
    })
    const small = resolveTargetPolicy(config, {
      provider: 'small-provider',
      model: 'shared-id',
    })
    const otherProvider = resolveTargetPolicy(config, {
      provider: 'large-provider',
      model: 'shared-id',
    })

    expect(resolveCompactSpec(small, 1_000)).toMatchObject({
      thresholdTokens: 500,
      retainTokens: 120,
    })
    expect(resolveCompactSpec(otherProvider, 2_000)).toMatchObject({
      thresholdTokens: 1_600,
      retainTokens: 200,
    })

    const ratioOverride = resolveTargetPolicy(resolveConfig({
      retainTokens: 200,
      modelPolicies: [{
        provider: 'ratio-provider',
        model: 'ratio-model',
        thresholdRatio: 0.6,
        retainRatio: 0.2,
        summarizationProvider: 'summary-provider',
        summarizationModel: 'summary-model',
        maxTokens: 512,
        compactionRetries: 2,
        maxOverflowRetries: 3,
      }],
    }), { provider: 'ratio-provider', model: 'ratio-model' })
    expect(resolveCompactSpec(ratioOverride, 2_000)).toMatchObject({
      thresholdTokens: 1_200,
      retainTokens: 400,
      summarizationProvider: 'summary-provider',
      summarizationModel: 'summary-model',
      maxTokens: 512,
      compactionRetries: 2,
      maxOverflowRetries: 3,
    })
  })

  it('inherits, clears, and replaces the summarization target as a pair', () => {
    const config = resolveConfig({
      summarizationProvider: 'default-provider',
      summarizationModel: 'default-model',
      modelPolicies: [
        { provider: 'inherit-provider', model: MODEL },
        {
          provider: 'clear-provider',
          model: MODEL,
          summarizationProvider: '',
          summarizationModel: '',
        },
        {
          provider: 'replace-provider',
          model: MODEL,
          summarizationProvider: 'replacement-provider',
          summarizationModel: 'replacement-model',
        },
      ],
    })

    expect(resolveTargetPolicy(config, { provider: 'inherit-provider', model: MODEL }))
      .toMatchObject({
        summarizationProvider: 'default-provider',
        summarizationModel: 'default-model',
      })
    expect(resolveTargetPolicy(config, { provider: 'clear-provider', model: MODEL }))
      .toMatchObject({ summarizationProvider: '', summarizationModel: '' })
    expect(resolveTargetPolicy(config, { provider: 'replace-provider', model: MODEL }))
      .toMatchObject({
        summarizationProvider: 'replacement-provider',
        summarizationModel: 'replacement-model',
      })
  })

  it('validates common values and pressure-policy invariants', () => {
    const bad = [
      [{ maxTokens: 0 }, /maxTokens/],
      [{ compactionRetries: -1 }, /compactionRetries/],
      [{ maxOverflowRetries: -1 }, /maxOverflowRetries/],
      [{ maxPressureFailures: 0 }, /maxPressureFailures \(0\) must be a positive integer/],
      [{ maxPressureFailures: 1.5 }, /maxPressureFailures \(1.5\) must be a positive integer/],
      [{ modelPolicies: [{ provider: MODEL, model: MODEL, maxPressureFailures: -1 }] }, /modelPolicies\[0\]\.maxPressureFailures/],
      [{ auto: 'yes' }, /auto must be a boolean/],
      [{ summarizationProvider: 1 }, /summarizationProvider must be a string/],
      [{ summarizationModel: 1 }, /summarizationModel must be a string/],
      [{ checkpointGuidance: 42 }, /checkpointGuidance must be a string/],
      [{ checkpointWordBudget: -1 }, /checkpointWordBudget/],
      [{ checkpointWordBudget: 2.5 }, /checkpointWordBudget/],
      [{ checkpointWordBudget: '4000' }, /checkpointWordBudget/],
      [{ modelPolicies: [{ provider: MODEL, model: MODEL, checkpointWordBudget: -1 }] }, /modelPolicies\[0\]\.checkpointWordBudget/],
      [{ pruneHeadroomRatio: -0.1 }, /pruneHeadroomRatio \(-0.1\) must be a number in \[0, 1\]/],
      [{ pruneHeadroomRatio: 1.5 }, /pruneHeadroomRatio \(1.5\) must be a number in \[0, 1\]/],
      [{ pruneHeadroomRatio: Number.NaN }, /pruneHeadroomRatio \(NaN\) must be a number in \[0, 1\]/],
      [{ pruneHeadroomRatio: '0.5' }, /pruneHeadroomRatio \(0.5\) must be a number in \[0, 1\]/],
      [{ replayRetainedTail: 'yes' }, /replayRetainedTail must be a boolean/],
      [{ modelPolicies: [{ provider: MODEL, model: MODEL, pruneHeadroomRatio: 2 }] }, /modelPolicies\[0\]\.pruneHeadroomRatio/],
      [{ summarizationProvider: MODEL }, /must be set together/],
      [{ summarizationModel: MODEL }, /must be set together/],
      [{ summarizationProvider: '' }, /must be set together/],
      [{ summarizationModel: '' }, /must be set together/],
      [{ thresholdRatio: 0 }, /number in \(0, 1\]/],
      [{ thresholdRatio: 1.1 }, /number in \(0, 1\]/],
      [{ retainRatio: 0.9 }, /retainRatio \(0.9\) must be less than the resolved thresholdRatio \(0.8\)/],
      [{ thresholdRatio: 0.1 }, /retainRatio \(0.16\) must be less than the resolved thresholdRatio \(0.1\)/],
      [{ retainTokens: -1 }, /non-negative integer/],
      [{ retainRatio: 0.2, retainTokens: 100 }, /mutually exclusive/],
      [{ modelPolicies: {} }, /modelPolicies must be an array/],
      [{ modelPolicies: [1] }, /modelPolicies\[0\] must be an object/],
      [{ modelPolicies: [null] }, /modelPolicies\[0\] must be an object/],
      [{ modelPolicies: [[]] }, /modelPolicies\[0\] must be an object/],
      [{ modelPolicies: [{ provider: 1, model: MODEL }] }, /provider must be a non-empty string/],
      [{ modelPolicies: [{ provider: '', model: MODEL }] }, /provider must be a non-empty string/],
      [{ modelPolicies: [{ provider: MODEL, model: 1 }] }, /model must be a non-empty string/],
      [{ modelPolicies: [{ provider: MODEL, model: '' }] }, /model must be a non-empty string/],
      [{ modelPolicies: [{ provider: MODEL, model: MODEL, summarizationProvider: 1 }] }, /summarizationProvider must be a string/],
      [{
        summarizationProvider: 'default-provider',
        summarizationModel: 'default-model',
        modelPolicies: [{ provider: MODEL, model: MODEL, summarizationModel: '' }],
      }, /modelPolicies\[0\].*must be set together/],
      [{
        summarizationProvider: 'default-provider',
        summarizationModel: 'default-model',
        modelPolicies: [{ provider: MODEL, model: MODEL, summarizationProvider: '' }],
      }, /modelPolicies\[0\].*must be set together/],
      [{ modelPolicies: [{ provider: MODEL, model: MODEL, retainRatio: 0.2, retainTokens: 100 }] }, /mutually exclusive/],
      [
        { modelPolicies: [{ provider: MODEL, model: MODEL, thresholdRatio: 0.1 }] },
        /modelPolicies\[0\]: retainRatio \(0.16\).*thresholdRatio \(0.1\)/,
      ],
      [
        { modelPolicies: [{ provider: MODEL, model: MODEL, retainRatio: 0.9 }] },
        /modelPolicies\[0\]: retainRatio \(0.9\).*thresholdRatio \(0.8\)/,
      ],
      [{ modelPolicies: [{ provider: MODEL, model: MODEL }, { provider: MODEL, model: MODEL }] }, /duplicate model policy/],
      [{ models: { [MODEL]: { retainTokens: 10 } } }, /BasicCompactionConfig: unknown key "models"/],
      [{ thresholdRato: 0.5 }, /BasicCompactionConfig: unknown key "thresholdRato"/],
    ] as Array<[unknown, RegExp]>

    for (const [config, pattern] of bad) {
      expect(() => resolveConfig(config as BasicCompactionConfig)).toThrow(pattern)
    }

    const invalidPressure = resolveTargetPolicy(resolveConfig({
      thresholdRatio: 0.5,
      retainTokens: 500,
    }), { provider: MODEL, model: MODEL })
    expect(() => resolveCompactSpec(invalidPressure, 1_000)).toThrow(/less than threshold/)
    expect(() => resolveCompactSpec(invalidPressure, 1.5)).toThrow(/positive integer/)
    expect(() => resolveCompactSpec(invalidPressure, 0)).toThrow(/positive integer/)
  })

})

describe('pressure measurement and retention', () => {
  const compactConfig: BasicCompactionConfig = {
    auto: false,
    thresholdRatio: 0.5,
    retainTokens: 180,
  }

  it('skips when no durable routed model exists instead of using AgentOptions fallback', async () => {
    const compact = service(compactConfig)
    const session = Session.create(SessionId('headerless'))
    session.append('turn/start', { turn: 1 })
    await expect(compact.compactIfNeeded(agent(session, MODEL), 'pressure', SIGNAL))
      .resolves.toBeNull()
    expect(compact.calls).toHaveLength(0)
  })

  it('meters an unlisted model when its provider adapter supplies context metadata', async () => {
    const compact = service(compactConfig)
    const session = conversation()
    session.append('request/header', {
      header: { config: { provider: 'unlisted-provider', model: 'unlisted-model' } },
      reason: 'resume',
    })
    await expect(compactIfNeeded(compact, session))
      .resolves.not.toBeNull()
  })

  it('forwards turn cancellation to proactive model metadata resolution', async () => {
    const ctx = createContext()
    const resolveModelInfo = vi.spyOn(ctx.llm, 'resolveModelInfo')
    const compact = service(compactConfig, ctx)
    const session = conversation()
    const signal = new AbortController().signal

    await expect(compact.compactIfNeeded(agent(session, MODEL), 'pressure', signal))
      .resolves.not.toBeNull()
    expect(resolveModelInfo).toHaveBeenCalledWith(MODEL, MODEL, signal)
  })

  it('re-resolves capacity after a same-model-id provider switch in one session', async () => {
    const ctx = new Context()
    void new LlmRuntime(ctx)
    void new TokenMeter(ctx)
    ctx.llm.registerAdapter(['large', 'small'], new RoutedContextAdapter({
      large: 10_000,
      small: 1_000,
    }))
    const compact = service({
      auto: false,
      thresholdRatio: 0.5,
      retainRatio: 0.1,
    }, ctx)
    const session = conversation(4)
    session.append('request/header', {
      header: { config: { provider: 'large', model: 'shared-id' } },
      reason: 'resume',
    })
    await expect(compactIfNeeded(compact, session)).resolves.toBeNull()

    session.append('request/header', {
      header: { config: { provider: 'small', model: 'shared-id' } },
      reason: 'change',
    })
    await expect(compactIfNeeded(compact, session)).resolves.not.toBeNull()
  })

  it('requires capacity only for proactive pressure, not provider-confirmed overflow', async () => {
    const ctx = new Context()
    void new LlmRuntime(ctx)
    void new TokenMeter(ctx)
    ctx.llm.registerAdapter(['unknown-context'], new ContextAdapter(1_000))
    vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation((provider, model) => Promise.resolve({
      provider,
      id: model,
      name: model,
    }))
    const compact = service(compactConfig, ctx)
    const session = conversation(4)
    session.append('request/header', {
      header: { config: { provider: 'unknown-context', model: 'model' } },
      reason: 'resume',
    })

    await expect(compactIfNeeded(compact, session, 'pressure'))
      .rejects.toThrow(/no context capacity for unknown-context\/model/)
    await expect(compactIfNeeded(compact, session, 'context-overflow'))
      .resolves.not.toBeNull()
  })

  it('declines forced overflow when the whole surface is one indivisible tool pair', async () => {
    const compact = service(compactConfig)
    const session = Session.create(SessionId('single-tool-pair'))
    const callId = CallId('single-call')
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL } },
      reason: 'initial',
    })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
        source: {
          kind: 'model',
          ...{ provider: MODEL, model: MODEL },
        },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 1, step: 1, callId, name: 'read', arguments: '{}' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: 'result' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    const generation = session.surface.replaceGeneration

    await expect(compactIfNeeded(compact, session, 'context-overflow')).resolves.toBeNull()
    expect(session.surface.replaceGeneration).toBe(generation)
    expect(session.events.some(event => event.type === 'compaction/start')).toBe(false)
  })

  it('does nothing below threshold and compacts a priced head above threshold', async () => {
    const compact = service(compactConfig)
    expect(await compactIfNeeded(compact, conversation(2))).toBeNull()

    const session = conversation(4)
    const result = await compactIfNeeded(compact, session)
    expect(result).not.toBeNull()
    expect(result?.shadowedSeqs.length).toBeGreaterThan(2)
    expect(session.surface.nodes.length).toBeLessThan(8)
  })

  it('counts the durable routed request envelope without putting it on the surface', async () => {
    const compact = service({
      auto: false,
      thresholdRatio: 0.9,
      retainTokens: 50,
    })
    const session = conversation(2, 'x'.repeat(600))
    expect(await compactIfNeeded(compact, session)).toBeNull()

    session.append('request/header', {
      header: {
        config: { provider: MODEL, model: MODEL },
        system: 's'.repeat(2_000),
      },
      reason: 'resume',
    })
    const result = await compactIfNeeded(compact, session)
    expect(result).not.toBeNull()
  })

  it('uses the latest logged request envelope without an AgentOptions override', async () => {
    const ctx = createContext()
    const compact = service({
      auto: false,
      thresholdRatio: 0.5,
      retainTokens: 180,
    }, ctx)
    const session = conversation(4)
    session.append('request/header', {
      header: { config: { provider: 'actual', model: 'actual' } },
      reason: 'initial',
    })
    const measure = vi.spyOn(ctx.tokenMeter, 'measure')

    const result = await compactIfNeeded(compact, session, 'pressure', 'fallback')
    expect(result).not.toBeNull()
    expect(session.requestHeader()?.config.model).toBe('actual')
    expect(measure.mock.calls[0]).toEqual([session])
  })

  it('declines when envelope pressure is high but the surface has no compactable range', async () => {
    const compact = service(compactConfig)
    const empty = Session.create(SessionId('empty'))
    empty.append('turn/start', { turn: 1 })
    empty.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL }, system: 'x'.repeat(100_000) },
      reason: 'initial',
    })
    expect(await compactIfNeeded(compact, empty)).toBeNull()

    const retained = conversation(1)
    retained.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL }, system: 'x'.repeat(100_000) },
      reason: 'resume',
    })
    expect(await compactIfNeeded(compact, retained)).toBeNull()
  })

  it('uses one unified measurement for each pressure-and-retention decision', async () => {
    const ctx = createContext()
    const compact = service(compactConfig, ctx)
    const measure = vi.spyOn(ctx.tokenMeter, 'measure')
    const stop = new Error('stop after first decision')
    // One measurement decides pressure and retention; the transaction prices its own snapshot.
    let measuredBeforeSummary = 0
    compact.mutateDuringSummary = () => { measuredBeforeSummary = measure.mock.calls.length }
    compact.error = stop

    await expect(compactIfNeeded(compact, conversation(4))).rejects.toBe(stop)
    expect(measuredBeforeSummary).toBe(2)
  })

  it('bounds retries when a shrinking checkpoint remains above threshold', async () => {
    const compact = service({
      auto: false,
      compactionRetries: 0,
      thresholdRatio: 0.3,
      retainTokens: 180,
    })
    compact.summary = Array.from({ length: 7 }, (_, index) => ({
      type: 'text',
      text: `summary ${index}`,
    }))

    await expect(compactIfNeeded(compact, conversation(4)))
      .rejects.toThrow(/still above threshold after 1 compaction attempts/)
  })

  it('spends its compactionRetries on another pass when the first one stays above threshold', async () => {
    const compact = service({
      auto: false,
      compactionRetries: 1,
      thresholdRatio: 0.3,
      retainTokens: 180,
    })
    // The first checkpoint is too large to clear pressure; the retry's is small enough.
    compact.summary = Array.from({ length: 7 }, (_, index) => ({
      type: 'text',
      text: `summary ${index}`,
    }))
    compact.mutateDuringSummary = () => {
      if (compact.calls.length === 2) compact.summary = [{ type: 'text', text: 'small checkpoint' }]
    }

    expect(await compactIfNeeded(compact, conversation(4))).not.toBeNull()
    expect(compact.calls).toHaveLength(2)
  })

  it('compacts at exactly the threshold and stays idle one token below it', async () => {
    const total = createContext().tokenMeter.measure(conversation(4)).totalTokens
    // thresholdRatio 1 puts thresholdTokens at the window size, so the window sets the boundary.
    const atThreshold = service({ auto: false, thresholdRatio: 1, retainTokens: 50 }, createContext(total))
    expect(await compactIfNeeded(atThreshold, conversation(4))).not.toBeNull()

    const belowThreshold = service({ auto: false, thresholdRatio: 1, retainTokens: 50 }, createContext(total + 1))
    expect(await compactIfNeeded(belowThreshold, conversation(4))).toBeNull()
    expect(belowThreshold.calls).toHaveLength(0)
  })

  it('bounds the pressure-path region so the replay, its output cap and the 10% overhead fit the window', async () => {
    const contextWindow = 4_000
    const retainTokens = 50
    const overhead = Math.ceil(contextWindow * 0.1)
    const ctx = createContext(contextWindow)
    const session = conversation(8)
    const priced = ctx.tokenMeter.measure(session)
    const unbounded = selectCompactableRange(session, priced, retainTokens)!
    // Reserve enough output that only about half of the unbounded region still fits.
    const maxTokens = contextWindow - overhead - Math.floor(regionTokens(priced, unbounded.end) / 2)
    const expected = selectCompactableRange(session, priced, retainTokens, contextWindow - maxTokens - overhead)!
    expect(expected.end).toBeLessThan(unbounded.end)
    expect(regionTokens(priced, expected.end) + maxTokens + overhead).toBeLessThanOrEqual(contextWindow)

    const compact = service({
      auto: false,
      // Between the pre- and post-compaction totals, so one capped pass is enough.
      thresholdRatio: (priced.totalTokens - regionTokens(priced, expected.end) / 2) / contextWindow,
      retainTokens,
      maxTokens,
    }, ctx)
    const result = await compactIfNeeded(compact, session)
    expect(result?.shadowedRange).toEqual({ start: expected.start, end: expected.end })
  })

  it.each([
    ['provider', { provider: '', model: MODEL }],
    ['model', { provider: MODEL, model: '' }],
  ])('treats a durable route with an empty %s as no route', async (_field, config) => {
    const compact = service(compactConfig)
    const session = conversation(4)
    session.append('request/header', { header: { config }, reason: 'resume' })

    await expect(compactIfNeeded(compact, session)).resolves.toBeNull()
    expect(compact.calls).toHaveLength(0)
  })

  it('rounds a retention cut head-ward to preserve tool-call/result pairing', async () => {
    const compact = service({
      auto: false,
      thresholdRatio: 0.8,
      retainTokens: 80,
    }, createContext(4_000))
    const session = toolConversation()
    const result = await compactIfNeeded(compact, session)
    expect(result).not.toBeNull()

    const messages = session.deriveMessages()
    const calls = new Set<string>()
    for (const message of messages) {
      for (const block of message.content) {
        if (block.type === 'tool-call') calls.add(block.id)
        if (block.type === 'tool-result') expect(calls.has(block.toolCallId)).toBe(true)
      }
    }
  })

  it('rejects a priced surface that is not the current positional surface', () => {
    const ctx = createContext()
    const session = conversation(2)
    const priced = ctx.tokenMeter.measure(session)
    expect(() => selectCompactableRange(session, {
      ...priced,
      nodes: priced.nodes.slice(1),
    }, 1)).toThrow(/does not match/)
  })

  it('caps the replayed region so the summarization request itself can fit', () => {
    const ctx = createContext()
    const session = conversation(6)
    const priced = ctx.tokenMeter.measure(session)
    const unbounded = selectCompactableRange(session, priced, 0)
    expect(unbounded).not.toBeNull()

    const ceiling = Math.floor(regionTokens(priced, unbounded!.end) / 2)
    const capped = selectCompactableRange(session, priced, 0, ceiling)

    expect(capped).not.toBeNull()
    expect(capped!.end).toBeLessThan(unbounded!.end)
    expect(regionTokens(priced, capped!.end)).toBeLessThanOrEqual(ceiling)
  })

  it('stands the ceiling down rather than vetoing compaction it cannot satisfy', () => {
    const ctx = createContext()
    const session = conversation(3)
    const priced = ctx.tokenMeter.measure(session)

    // A window too small for even one node must still compact: an oversized
    // replay may be accepted, while declining guarantees the session grows.
    expect(selectCompactableRange(session, priced, 0, 1))
      .toEqual(selectCompactableRange(session, priced, 0))
  })

  it('declines when rounding a cut would consume the only tool pair', () => {
    const ctx = createContext()
    const session = Session.create(SessionId('one-tool-pair'))
    const callId = CallId('only')
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
        source: {
          kind: 'model',
          ...{ provider: MODEL, model: MODEL },
        },
      }),
    }, { surfaceOp: 'append' })
    session.append('tool/call', { turn: 1, step: 1, callId, name: 'read', arguments: '{}' })
    session.append('tool/result', {
      turn: 1,
      step: 1,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: 'result' }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })

    const priced = ctx.tokenMeter.measure(session)
    expect(selectCompactableRange(session, priced, 1)).toBeNull()
  })
})

describe('repeated step-pressure failures', () => {
  const pausedAfter = (count: number): string =>
    `step compaction is paused after ${count} consecutive failures until a compaction succeeds or the model changes`

  /** One agent over a conversation above the threshold, with the engine's warnings collected. */
  function pressured(config: BasicCompactionConfig = {}) {
    const ctx = createContext()
    const warnings: string[] = []
    ctx.logger.warn = ((message: string) => void warnings.push(message)) as typeof ctx.logger.warn
    const compact = service({ auto: false, thresholdRatio: 0.5, retainTokens: 180, ...config }, ctx)
    const session = conversation(4)
    const owner = agent(session, MODEL)
    const step = (signal = SIGNAL): Promise<CompactionResult | null> =>
      compact.compactIfNeeded(owner, 'pressure', signal)
    return { ctx, compact, session, owner, warnings, step }
  }

  it('stops requesting summaries after maxPressureFailures consecutive failures, until a compaction commits', async () => {
    const { ctx, compact, session, owner, warnings, step } = pressured({ maxPressureFailures: 2 })
    compact.error = new Error('summary unavailable')

    await expect(step()).rejects.toThrow('summary unavailable')
    expect(warnings).toEqual([])
    await expect(step()).rejects.toThrow('summary unavailable')
    expect(warnings).toEqual([pausedAfter(2)])

    // Paused: the surface is still above the threshold, and no third request is sent.
    compact.error = undefined
    await expect(step()).resolves.toBeNull()
    await expect(step()).resolves.toBeNull()
    expect(compact.calls).toHaveLength(2)

    // A step that fails while paused is reported, and the pause is announced once.
    vi.spyOn(ctx.llm, 'resolveModelInfo').mockRejectedValueOnce(new Error('model lookup failed'))
    await expect(step()).rejects.toThrow('model lookup failed')
    expect(warnings).toEqual([pausedAfter(2)])

    // A compaction that commits through another entry point ends the pause.
    const nodes = session.surface.nodes
    await compact.compactRegion(nodes[0]!, nodes[1]!, owner, SIGNAL)
    await expect(step()).resolves.not.toBeNull()
    expect(compact.calls).toHaveLength(4)
  })

  it('pauses after one failure when the summary request does not fit the context window', async () => {
    const { compact, warnings, step } = pressured({ maxPressureFailures: 3 })
    const overflow = contextOverflow()
    compact.error = overflow

    await expect(step()).rejects.toBe(overflow)
    expect(warnings).toEqual([
      'step compaction is paused because the summary request does not fit the context window '
      + 'until a compaction succeeds or the model changes',
    ])
    // The transaction had already retried over smaller spans before it gave up.
    const sent = compact.calls.length
    expect(sent).toBeGreaterThan(1)

    compact.error = undefined
    await expect(step()).resolves.toBeNull()
    expect(compact.calls).toHaveLength(sent)
  })

  it('counts failures per routed model and starts over when the route changes', async () => {
    const { ctx, compact, session, step } = pressured({ maxPressureFailures: 1 })
    const route = (provider: string): void => {
      session.append('request/header', { header: { config: { provider, model: MODEL } }, reason: 'change' })
    }
    compact.error = new Error('summary unavailable')
    await expect(step()).rejects.toThrow('summary unavailable')
    await expect(step()).resolves.toBeNull()
    expect(compact.calls).toHaveLength(1)

    route('actual')
    await expect(step()).rejects.toThrow('summary unavailable')
    expect(compact.calls).toHaveLength(2)

    // A return to the first route starts over as well, whether the other
    // route failed in between or needed no summary at all.
    route(MODEL)
    await expect(step()).rejects.toThrow('summary unavailable')
    expect(compact.calls).toHaveLength(3)
    route('actual')
    vi.spyOn(ctx.tokenMeter, 'pressureTokens').mockReturnValueOnce(0)
    await expect(step()).resolves.toBeNull()
    route(MODEL)
    await expect(step()).rejects.toThrow('summary unavailable')
    expect(compact.calls).toHaveLength(4)
  })

  it('counts only a step whose summary request was spent: not a cancelled one, nor a failure before the request', async () => {
    const { ctx, compact, warnings, step } = pressured({ maxPressureFailures: 1 })
    const controller = new AbortController()
    compact.mutateDuringSummary = () => {
      controller.abort()
    }
    compact.error = new Error('cancelled mid-summary')
    await expect(step(controller.signal)).rejects.toThrow('cancelled mid-summary')

    const resolveModelInfo = vi.spyOn(ctx.llm, 'resolveModelInfo')
    resolveModelInfo.mockImplementationOnce((provider, model) => Promise.resolve({ provider, id: model, name: model }))
    await expect(step()).rejects.toThrow(/no context capacity/)
    resolveModelInfo.mockRejectedValueOnce(new Error('model lookup failed'))
    await expect(step()).rejects.toThrow('model lookup failed')
    expect(warnings).toEqual([])

    compact.mutateDuringSummary = undefined
    compact.error = undefined
    await expect(step()).resolves.not.toBeNull()
    expect(compact.calls).toHaveLength(2)
  })

  it('keeps the count across a step that needed no summary', async () => {
    const { ctx, compact, warnings, step } = pressured({ maxPressureFailures: 2 })
    compact.error = new Error('summary unavailable')
    await expect(step()).rejects.toThrow('summary unavailable')

    // Pressure is gone for one step: nothing was requested, so nothing shows a summary can be written.
    vi.spyOn(ctx.tokenMeter, 'pressureTokens').mockReturnValueOnce(0)
    await expect(step()).resolves.toBeNull()
    expect(warnings).toEqual([])

    await expect(step()).rejects.toThrow('summary unavailable')
    expect(warnings).toEqual([pausedAfter(2)])
    await expect(step()).resolves.toBeNull()
    expect(compact.calls).toHaveLength(2)
  })

  it('counts a step whose checkpoint committed and still left pressure at the threshold', async () => {
    const nonConverging: BasicCompactionConfig = { compactionRetries: 0, thresholdRatio: 0.3 }
    const largeSummary = (): ContentBlock[] =>
      Array.from({ length: 7 }, (_, index) => ({ type: 'text', text: `summary ${index}` }))

    const { compact, session, step } = pressured({ ...nonConverging, maxPressureFailures: 1 })
    compact.summary = largeSummary()
    await expect(step()).rejects.toThrow(/still above threshold after 1 compaction attempts/)
    expect(session.events.some(event => event.type === 'compaction/summary')).toBe(true)
    await expect(step()).resolves.toBeNull()
    expect(compact.calls).toHaveLength(1)

    // With one more failure allowed, the same second step spends another summary.
    const control = pressured({ ...nonConverging, maxPressureFailures: 2 })
    control.compact.summary = largeSummary()
    await expect(control.step()).rejects.toThrow(/still above threshold after 1 compaction attempts/)
    await expect(control.step()).rejects.toThrow()
    expect(control.compact.calls).toHaveLength(2)
  })
})

describe('optional model-free tool-result pruning', () => {
  const pruneConfig = { thresholdChars: 100, headChars: 20, tailChars: 10 }

  it('does not prune a below-pressure session opportunistically', async () => {
    const ctx = createContext(10_000)
    const prune = new ToolResultPruner(ctx, pruneConfig)
    const compact = new TestCompactionEngine(ctx, {
      auto: false,
      thresholdRatio: 0.8,
      retainTokens: 100,
    })
    const session = oversizedToolResult()
    const pruneSession = vi.spyOn(prune, 'pruneSession')

    expect(await compactIfNeeded(compact, session)).toBeNull()
    expect(pruneSession).not.toHaveBeenCalled()
    expect(compact.calls).toHaveLength(0)
    expect(session.surface.replaceGeneration).toBe(0)
  })

  it('skips LLM summarization when pruning alone clears pressure', async () => {
    const ctx = createContext(1_000)
    void new ToolResultPruner(ctx, pruneConfig)
    const compact = new TestCompactionEngine(ctx, {
      auto: false,
      thresholdRatio: 0.5,
      retainTokens: 50,
    })
    const session = oversizedToolResult()

    expect(ctx.tokenMeter.measure(session).totalTokens).toBeGreaterThanOrEqual(500)
    expect(await compactIfNeeded(compact, session)).toBeNull()
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeLessThan(500)
    expect(compact.calls).toHaveLength(0)
    expect(session.surface.replaceGeneration).toBe(1)
  })

  it('prunes every over-budget result in one pass when that restores the headroom', async () => {
    // The oldest replacement already makes the provider re-read the request
    // from that node on, so a pass that runs at all takes every result: three
    // replacements, three surface generations, and no summary.
    const ctx = createContext(12_000)
    const prune = new ToolResultPruner(ctx, pruneConfig)
    const compact = new TestCompactionEngine(ctx, {
      auto: false,
      thresholdRatio: 0.5,
      retainTokens: 50,
    })
    const session = toolConversation()
    const before = ctx.tokenMeter.measure(session).totalTokens
    const preview = prune.previewSession(session)
    expect(before).toBeGreaterThanOrEqual(6_000)
    expect(before - preview.tokensRemoved).toBeLessThan(6_000 - 1_200)

    expect(await compactIfNeeded(compact, session)).toBeNull()
    expect(compact.calls).toHaveLength(0)
    expect(ctx.tokenMeter.measure(session).totalTokens).toBe(before - preview.tokensRemoved)
    expect(session.surface.replaceGeneration).toBe(3)
  })

  it('summarizes the surface as it stands when pruning cannot restore the headroom', async () => {
    // Same session, but the pass must now free a third of the window below the
    // threshold, which three small results cannot: no result is rewritten, and
    // the summarizer reads them in full.
    const ctx = createContext(12_000)
    void new ToolResultPruner(ctx, pruneConfig)
    const compact = new TestCompactionEngine(ctx, {
      auto: false,
      thresholdRatio: 0.5,
      retainTokens: 50,
      pruneHeadroomRatio: 1 / 3,
    })
    const session = toolConversation()

    expect(await compactIfNeeded(compact, session)).not.toBeNull()
    expect(compact.calls).toHaveLength(1)
    expect(summarizedText(compact.calls[0]!.input)).toContain('result 1 '.repeat(300))
    expect(summarizedText(compact.calls[0]!.input)).not.toContain('tool result middle pruned')
    expect(session.events.some(event => event.type === 'compaction/prune')).toBe(false)
  })

  it('never prunes on pressure at headroom ratio 1 and accepts any clearing pass at 0', async () => {
    const never = createContext(12_000)
    void new ToolResultPruner(never, pruneConfig)
    const summarizing = new TestCompactionEngine(never, {
      auto: false, thresholdRatio: 0.5, retainTokens: 50, pruneHeadroomRatio: 1,
    })
    const summarized = toolConversation()
    expect(await compactIfNeeded(summarizing, summarized)).not.toBeNull()
    expect(summarized.events.some(event => event.type === 'compaction/prune')).toBe(false)

    // One token under the threshold after the pass is enough at ratio 0.
    const session = toolConversation()
    const relief = new ToolResultPruner(createContext(), pruneConfig).previewSession(session).tokensRemoved
    const total = createContext().tokenMeter.measure(session).totalTokens
    const any = createContext(total - relief + 1)
    void new ToolResultPruner(any, pruneConfig)
    const pruning = new TestCompactionEngine(any, {
      auto: false, thresholdRatio: 1, retainTokens: 50, pruneHeadroomRatio: 0,
    })
    expect(await compactIfNeeded(pruning, session)).toBeNull()
    expect(pruning.calls).toHaveLength(0)
    expect(session.surface.replaceGeneration).toBe(3)
  })

  it('prunes as the only reduction left when nothing can be summarized', async () => {
    // One indivisible tool unit: no range to summarize, and a headroom the
    // pass cannot restore, so it does not run ahead of the range selection.
    const ctx = createContext(1_000)
    void new ToolResultPruner(ctx, pruneConfig)
    const compact = new TestCompactionEngine(ctx, {
      auto: false,
      thresholdRatio: 0.5,
      retainTokens: 50,
      pruneHeadroomRatio: 0.5,
    })
    const session = oversizedToolResult()
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeGreaterThanOrEqual(500)

    expect(await compactIfNeeded(compact, session)).toBeNull()
    expect(compact.calls).toHaveLength(0)
    expect(session.surface.replaceGeneration).toBe(1)
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeLessThan(500)
  })

  describe('when the summary fails on the untouched surface', () => {
    /** A window whose threshold the pass clears by 100 tokens without restoring the headroom. */
    function clearable(session: Session): { ctx: Context; thresholdTokens: number } {
      const probe = createContext()
      const total = probe.tokenMeter.measure(session).totalTokens
      const relief = new ToolResultPruner(probe, pruneConfig).previewSession(session).tokensRemoved
      const thresholdTokens = total - relief + 100
      const ctx = createContext(2 * thresholdTokens)
      void new ToolResultPruner(ctx, pruneConfig)
      return { ctx, thresholdTokens }
    }
    const failing: BasicCompactionConfig = { auto: false, thresholdRatio: 0.5, retainTokens: 50, pruneHeadroomRatio: 0.4 }
    const pruned = (session: Session): boolean => session.events.some(event => event.type === 'compaction/prune')

    it('prunes when that alone clears the threshold, and still reports the failure', async () => {
      const session = toolConversation()
      const { ctx, thresholdTokens } = clearable(session)
      const compact = new TestCompactionEngine(ctx, failing)
      compact.error = new Error('summary unavailable')

      await expect(compactIfNeeded(compact, session)).rejects.toThrow('summary unavailable')
      expect(compact.calls).toHaveLength(1)
      expect(pruned(session)).toBe(true)
      expect(ctx.tokenMeter.measure(session).totalTokens).toBe(thresholdTokens - 100)
    })

    it('leaves the surface alone when pruning would not clear the threshold', async () => {
      const ctx = createContext(2_000)
      void new ToolResultPruner(ctx, pruneConfig)
      const compact = new TestCompactionEngine(ctx, failing)
      compact.error = new Error('summary unavailable')
      const session = toolConversation()

      await expect(compactIfNeeded(compact, session)).rejects.toThrow('summary unavailable')
      expect(pruned(session)).toBe(false)
    })

    it('leaves the surface alone when the step was cancelled', async () => {
      const session = toolConversation()
      const compact = new TestCompactionEngine(clearable(session).ctx, failing)
      const controller = new AbortController()
      compact.mutateDuringSummary = () => {
        controller.abort()
        throw new Error('cancelled mid-summary')
      }

      await expect(compact.compactIfNeeded(agent(session, MODEL), 'pressure', controller.signal))
        .rejects.toThrow('cancelled mid-summary')
      expect(pruned(session)).toBe(false)
    })

    it('counts the failed summary even when the pruning pass then throws', async () => {
      const session = toolConversation()
      const compact = new TestCompactionEngine(clearable(session).ctx, { ...failing, maxPressureFailures: 1 })
      const owner = agent(session, MODEL)
      compact.error = new Error('summary unavailable')
      const pruneSession = vi.spyOn(ToolResultPruner.prototype, 'pruneSession').mockImplementationOnce(() => {
        throw new Error('pruner exploded')
      })

      await expect(compact.compactIfNeeded(owner, 'pressure', SIGNAL)).rejects.toThrow('pruner exploded')
      // The failure was counted before the pass ran, so this step is paused.
      await expect(compact.compactIfNeeded(owner, 'pressure', SIGNAL)).resolves.toBeNull()
      pruneSession.mockRestore()
      expect(compact.calls).toHaveLength(1)
    })

    describe('and repeated failures have paused the summary request', () => {
      const paused: BasicCompactionConfig = { ...failing, maxPressureFailures: 1 }

      /**
       * An engine paused by one failed summary while no pruner was loaded, so
       * the surface is still untouched. The optional pruner is installed
       * afterwards, in a window whose threshold its pass clears by 100 tokens.
       */
      async function pausedOnUnprunedSurface(session: Session) {
        const probe = createContext()
        const total = probe.tokenMeter.measure(session).totalTokens
        const relief = new ToolResultPruner(probe, pruneConfig).previewSession(session).tokensRemoved
        const thresholdTokens = total - relief + 100
        const ctx = createContext(2 * thresholdTokens)
        const compact = new TestCompactionEngine(ctx, paused)
        const owner = agent(session, MODEL)
        compact.error = new Error('summary unavailable')
        await expect(compact.compactIfNeeded(owner, 'pressure', SIGNAL)).rejects.toThrow('summary unavailable')
        compact.error = undefined
        void new ToolResultPruner(ctx, pruneConfig)
        return { ctx, thresholdTokens, compact, owner }
      }

      it('prunes when that alone clears the threshold, without a summary request', async () => {
        const session = toolConversation()
        const { ctx, thresholdTokens, compact, owner } = await pausedOnUnprunedSurface(session)

        await expect(compact.compactIfNeeded(owner, 'pressure', SIGNAL)).resolves.toBeNull()
        expect(compact.calls).toHaveLength(1)
        expect(pruned(session)).toBe(true)
        expect(ctx.tokenMeter.measure(session).totalTokens).toBe(thresholdTokens - 100)
      })

      it('leaves the surface alone when pruning would not clear the threshold', async () => {
        const ctx = createContext(2_000)
        void new ToolResultPruner(ctx, pruneConfig)
        const compact = new TestCompactionEngine(ctx, paused)
        compact.error = new Error('summary unavailable')
        const session = toolConversation()
        const owner = agent(session, MODEL)

        await expect(compact.compactIfNeeded(owner, 'pressure', SIGNAL)).rejects.toThrow('summary unavailable')
        await expect(compact.compactIfNeeded(owner, 'pressure', SIGNAL)).resolves.toBeNull()
        expect(compact.calls).toHaveLength(1)
        expect(pruned(session)).toBe(false)
      })

      it('leaves the surface alone when the step was cancelled', async () => {
        const session = toolConversation()
        const { ctx, thresholdTokens, compact, owner } = await pausedOnUnprunedSurface(session)
        const controller = new AbortController()
        vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementationOnce((provider, model) => {
          controller.abort()
          return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 2 * thresholdTokens } })
        })

        await expect(compact.compactIfNeeded(owner, 'pressure', controller.signal)).resolves.toBeNull()
        expect(compact.calls).toHaveLength(1)
        expect(pruned(session)).toBe(false)
      })
    })
  })

  it('reports a second summary that fails without pruning again', async () => {
    // The first checkpoint lands and the retained result is pruned after it;
    // the second summary is as large as the checkpoint it would replace.
    const ctx = createContext(2_000)
    void new ToolResultPruner(ctx, pruneConfig)
    const compact = new TestCompactionEngine(ctx, { auto: false, thresholdRatio: 0.5, retainTokens: 50 })
    compact.summary = [{ type: 'text', text: 'large checkpoint '.repeat(260) }]
    const session = toolConversation()

    await expect(compactIfNeeded(compact, session)).rejects.toThrow(/summary is not smaller/)
    expect(compact.calls).toHaveLength(2)
    expect(session.events.filter(event => event.type === 'compaction/prune')).toHaveLength(1)
  })

  it('prunes the retained surface after the checkpoint when the summary alone leaves pressure', async () => {
    // Pruning cannot clear this window by itself, so the summary runs over the
    // untouched surface. The retained tail still holds an over-budget result
    // that keeps pressure above the threshold; it is pruned once the checkpoint
    // has replaced the head, instead of spending a second summary.
    const ctx = createContext(2_000)
    void new ToolResultPruner(ctx, pruneConfig)
    const compact = new TestCompactionEngine(ctx, {
      auto: false,
      thresholdRatio: 0.5,
      retainTokens: 50,
    })
    const session = toolConversation()

    expect(await compactIfNeeded(compact, session)).not.toBeNull()
    expect(compact.calls).toHaveLength(1)
    expect(summarizedText(compact.calls[0]!.input)).not.toContain('tool result middle pruned')
    const kinds = session.events.map(event => event.type)
    expect(kinds.indexOf('compaction/prune')).toBeGreaterThan(kinds.indexOf('compaction/end'))
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeLessThan(1_000)
  })

  it('spends another summary when pruning the retained surface is not enough', async () => {
    // The first checkpoint is too large to clear pressure even once the
    // retained result is pruned; the second one is small enough.
    const ctx = createContext(2_000)
    void new ToolResultPruner(ctx, pruneConfig)
    const compact = new TestCompactionEngine(ctx, {
      auto: false,
      thresholdRatio: 0.5,
      retainTokens: 50,
    })
    compact.summary = [{ type: 'text', text: 'large checkpoint '.repeat(260) }]
    compact.mutateDuringSummary = () => {
      if (compact.calls.length === 2) compact.summary = [{ type: 'text', text: 'small checkpoint' }]
    }
    const session = toolConversation()

    expect(await compactIfNeeded(compact, session)).not.toBeNull()
    expect(compact.calls).toHaveLength(2)
    expect(session.events.filter(event => event.type === 'compaction/prune')).toHaveLength(1)
  })

  it('goes straight to another summary when the retained surface has nothing over budget', async () => {
    const ctx = createContext()
    void new ToolResultPruner(ctx, pruneConfig)
    const compact = new TestCompactionEngine(ctx, {
      auto: false,
      compactionRetries: 1,
      thresholdRatio: 0.3,
      retainTokens: 180,
    })
    compact.summary = Array.from({ length: 7 }, (_, index) => ({ type: 'text', text: `summary ${index}` }))
    compact.mutateDuringSummary = () => {
      if (compact.calls.length === 2) compact.summary = [{ type: 'text', text: 'small checkpoint' }]
    }
    const session = conversation(4)

    expect(await compactIfNeeded(compact, session)).not.toBeNull()
    expect(compact.calls).toHaveLength(2)
    expect(session.events.some(event => event.type === 'compaction/prune')).toBe(false)
  })

  it('retains the original compaction-basic behavior without the optional plugin', async () => {
    const ctx = createContext(2_000)
    const compact = new TestCompactionEngine(ctx, {
      auto: false,
      thresholdRatio: 0.5,
      retainTokens: 50,
    })
    const session = oversizedToolResult(3_000, true)

    expect(await compactIfNeeded(compact, session)).not.toBeNull()
    expect(compact.calls).toHaveLength(1)
    const original = session.events.find(event => event.type === 'tool/result')
    expect(original?.type === 'tool/result' && original.data.message.content[0].content[0])
      .toEqual({ type: 'text', text: 'X'.repeat(3_000) })
    expect(session.events.filter(event =>
      event.type === 'tool/result' && event.surfaceOp !== 'append')).toHaveLength(0)
  })
})

describe('retained-tail replay on step pressure', () => {
  // A window that fits the pressured surface, a small output cap and the instruction.
  const replayConfig: BasicCompactionConfig = { auto: false, thresholdRatio: 0.5, retainTokens: 900, maxTokens: 100 }

  /** The summary event of the only compaction in a session. */
  function summaryData(session: Session): unknown {
    return session.events.findLast(event => event.type === 'compaction/summary')?.data
  }

  it('replays the retained tail after the span, so the request is the last one plus the instruction', async () => {
    const compact = new TestCompactionEngine(createContext(12_000), replayConfig)
    const session = toolConversation()
    const before = [...session.surface.nodes]
    const conversationMessages = session.deriveMessages()

    const result = await compactIfNeeded(compact, session)

    const retainedSeqs = before.slice(result!.shadowedSeqs.length)
    expect(retainedSeqs.length).toBeGreaterThan(0)
    const { input } = compact.calls[0]!
    expect(input.retained).toHaveLength(retainedSeqs.length)
    expect([...input.messages, ...input.retained!]).toEqual(conversationMessages)
    expect(summaryData(session)).toMatchObject({ shadowedSeqs: result!.shadowedSeqs, retainedSeqs })
  })

  it.each([
    ['the policy turns it off', { ...replayConfig, replayRetainedTail: false }],
    ['the request and its output cap exceed the window', { ...replayConfig, maxTokens: 6_000 }],
    ['another provider writes the summary', { ...replayConfig, summarizationProvider: 'other', summarizationModel: MODEL }],
    ['another model writes the summary', { ...replayConfig, summarizationProvider: MODEL, summarizationModel: 'other' }],
  ])('replays the span alone when %s', async (_label, config) => {
    const compact = new TestCompactionEngine(createContext(12_000), config)
    const session = toolConversation()

    expect(await compactIfNeeded(compact, session)).not.toBeNull()
    expect(compact.calls[0]!.input).not.toHaveProperty('retained')
    expect(summaryData(session)).not.toHaveProperty('retainedSeqs')
  })

  /**
   * Largest output cap at which the first summary still replays the retained
   * tail: the replay fits exactly while window - cap - instruction covers it.
   */
  async function largestReplayingCap(policy: BasicCompactionConfig): Promise<number> {
    let replays = 100
    let spanAlone = 6_000
    while (spanAlone - replays > 1) {
      const cap = Math.floor((replays + spanAlone) / 2)
      const compact = new TestCompactionEngine(createContext(12_000), { ...replayConfig, ...policy, maxTokens: cap })
      await compactIfNeeded(compact, toolConversation())
      if (compact.calls[0]!.input.retained === undefined) spanAlone = cap
      else replays = cap
    }
    return replays
  }

  it('leaves room for the length budget rule when it decides whether the tail fits', async () => {
    const unbudgeted = await largestReplayingCap({ checkpointWordBudget: 0 })
    const budgeted = await largestReplayingCap({ checkpointWordBudget: 4_000 })

    // The rule makes the instruction longer, so the same window fits a smaller cap beside the replay.
    expect(unbudgeted).toBeGreaterThan(100)
    expect(budgeted).toBeGreaterThan(100)
    expect(budgeted).toBeLessThan(unbudgeted)
  })

  it('does not log retained nodes for a summarizer that condensed the span alone', async () => {
    const compact = new TestCompactionEngine(createContext(12_000), replayConfig)
    compact.ignoreRetained = true
    const session = toolConversation()

    expect(await compactIfNeeded(compact, session)).not.toBeNull()
    expect(compact.calls[0]!.input.retained).toBeDefined()
    expect(summaryData(session)).not.toHaveProperty('retainedSeqs')
  })

  it('replays the retained tail on the first summary only', async () => {
    // A first checkpoint too large to clear pressure forces a second summary,
    // whose request follows a rewritten head and so replays the span alone.
    const compact = new TestCompactionEngine(createContext(12_000), replayConfig)
    compact.summary = [{ type: 'text', text: 'large checkpoint '.repeat(1_180) }]
    compact.mutateDuringSummary = () => {
      if (compact.calls.length === 2) compact.summary = [{ type: 'text', text: 'small checkpoint' }]
    }
    const session = toolConversation()

    expect(await compactIfNeeded(compact, session)).not.toBeNull()
    expect(compact.calls).toHaveLength(2)
    expect(compact.calls[0]!.input.retained).toBeDefined()
    expect(compact.calls[1]!.input).not.toHaveProperty('retained')
  })

  it('replays the retained tail when the policy names the routed model as the summarizer', async () => {
    const compact = new TestCompactionEngine(createContext(12_000), {
      ...replayConfig,
      summarizationProvider: MODEL,
      summarizationModel: MODEL,
    })
    const session = toolConversation()

    expect(await compactIfNeeded(compact, session)).not.toBeNull()
    expect(compact.calls[0]!.input.retained).toBeDefined()
  })

  it('replays the span alone when the retained surface ends on an unanswered tool call', async () => {
    const compact = new TestCompactionEngine(createContext(12_000), replayConfig)
    const session = toolConversation()
    session.append('step/start', { turn: 4, step: 1 })
    session.append('assistant/message', {
      turn: 4,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: CallId('unanswered'), name: 'read', arguments: '{}' }],
        source: { kind: 'model', provider: MODEL, model: MODEL },
      }),
    }, { surfaceOp: 'append' })

    expect(await compactIfNeeded(compact, session)).not.toBeNull()
    expect(compact.calls[0]!.input).not.toHaveProperty('retained')
  })

  it('drops the retained tail before shrinking the span when the summary request overflows', async () => {
    const compact = new TestCompactionEngine(createContext(12_000), replayConfig)
    compact.mutateDuringSummary = () => {
      if (compact.calls.length === 1) {
        throw Object.assign(new Error('request exceeds the context window'), { code: CONTEXT_WINDOW_EXCEEDED_CODE })
      }
    }
    const session = toolConversation()

    expect(await compactIfNeeded(compact, session)).not.toBeNull()
    expect(compact.calls).toHaveLength(2)
    expect(compact.calls[0]!.input.retained).toBeDefined()
    expect(compact.calls[1]!.input).not.toHaveProperty('retained')
    expect(compact.calls[1]!.input.messages).toEqual(compact.calls[0]!.input.messages)
    expect(summaryData(session)).not.toHaveProperty('retainedSeqs')
  })
})

describe('compaction region transaction', () => {
  it('lands a framed, replayable checkpoint with exact source seqs and token price', async () => {
    const compact = service()
    compact.rawOutput = [
      { type: 'reasoning', text: 'private compact thought' },
      ...compact.summary,
    ]
    compact.usage = { inputTokens: 40, outputTokens: 5 }
    const session = conversation(3)
    const before = [...session.surface.nodes]
    const result = await compact.compactRegion(
      before[0]!,
      before[3]!,
      agent(session, MODEL),
      SIGNAL,
    )

    expect(result.shadowedSeqs).toEqual(before.slice(0, 4))
    expect(result.shadowedTokenCount).toBeGreaterThan(0)
    expect(compact.calls[0]).toMatchObject({ signal: SIGNAL })
    expect(summarizedText(compact.calls[0]!.input)).toContain('fixture user 1')
    const summary = session.events.findLast(event => event.type === 'compaction/summary')
    expect(summary?.data).toMatchObject({
      shadowedSeqs: result.shadowedSeqs,
      shadowedTokenCount: result.shadowedTokenCount,
      provider: 'summary-provider',
      model: 'summary-model',
      maxTokens: 123,
      rawOutput: compact.rawOutput,
      usage: compact.usage,
    })
    expect(summary?.data).not.toHaveProperty('llmStreamCall')
    const head = session.deriveMessages()[0]!
    expect(head.content[0]?.type).toBe('text')
    expect(head.content[0]?.type === 'text' ? head.content[0].text : '').toContain('<compacted-summary>')
    expect(head.content.at(-1)).toEqual({ type: 'text', text: '</compacted-summary>' })

    const replay = Session.create(SessionId('replay'), [...session.events])
    expect(replay.deriveMessages()).toEqual(session.deriveMessages())
  })

  it('replays the latest routed header so the summarizer reuses the cache', async () => {
    const compact = service()
    const session = conversation(3)
    const tools = [{ name: 'do_thing', description: 'd', parameters: { type: 'object' } }]
    session.append('request/header', {
      header: { config: { provider: MODEL, model: MODEL }, system: 'CONVERSATION SYSTEM', tools },
      reason: 'resume',
    })
    const nodes = session.surface.nodes
    await compact.compactRegion(nodes[0]!, nodes[1]!, agent(session, MODEL), SIGNAL)

    const { input } = compact.calls[0]!
    expect(input.system).toBe('CONVERSATION SYSTEM')
    expect(input.tools).toEqual(tools)
    expect(summarizedText(input)).toContain('fixture user 1')
  })

  it.each([
    ['start missing', 9_001, undefined, /start seq 9001 not found/],
    ['end missing', undefined, 9_002, /end seq 9002 not found/],
  ])('rejects %s', async (_label, startOverride, endOverride, pattern) => {
    const compact = service()
    const session = conversation(2)
    const nodes = session.surface.nodes
    await expect(compact.compactRegion(
      startOverride ?? nodes[0]!,
      endOverride ?? nodes[1]!,
      agent(session, MODEL),
    )).rejects.toThrow(pattern)
  })

  it('rejects reversed and tool-unbalanced positional boundaries', async () => {
    const compact = service()
    const plain = conversation(2)
    const nodes = plain.surface.nodes
    await expect(compact.compactRegion(
      nodes[2]!,
      nodes[1]!,
      agent(plain, MODEL),
    )).rejects.toThrow(/is after end/)

    const tools = toolConversation()
    const toolNodes = tools.surface.nodes
    await expect(compact.compactRegion(
      toolNodes[2]!,
      toolNodes[4]!,
      agent(tools, MODEL),
    )).rejects.toThrow(/start seq .* not a balanced boundary/)
    await expect(compact.compactRegion(
      toolNodes[0]!,
      toolNodes[1]!,
      agent(tools, MODEL),
    )).rejects.toThrow(/end seq .* not a balanced boundary/)
  })

  it('requires an open turn and an idle compaction bracket', async () => {
    const compact = service()
    const closed = conversation(1)
    closed.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const nodes = closed.surface.nodes
    await expect(compact.compactRegion(
      nodes[0]!,
      nodes[1]!,
      agent(closed, MODEL),
    )).rejects.toThrow(/no open turn/)

    const locked = conversation(1)
    locked.append('compaction/start', {
      compactionId: CompactionId('locked-compaction'),
      turn: 2,
    })
    const lockedNodes = locked.surface.nodes
    await expect(compact.compactRegion(
      lockedNodes[0]!,
      lockedNodes[1]!,
      agent(locked, MODEL),
    )).rejects.toThrow(/already in progress/)
  })

  it('rejects a session with no turn boundary at all', async () => {
    const compact = service()
    const session = Session.create(SessionId('turnless'))
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'orphan' }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const node = session.surface.nodes[0]!

    await expect(compact.compactRegion(
      node,
      node,
      agent(session, MODEL),
    )).rejects.toThrow(/no open turn/)
  })

  it('rejects a meter snapshot that changed before summarization began', async () => {
    const ctx = createContext()
    const meter = ctx.tokenMeter
    const original = meter.measure.bind(meter)
    vi.spyOn(meter, 'measure').mockImplementationOnce((session) => {
      const measurement = original(session)
      return { ...measurement, nodes: measurement.nodes.slice(1) }
    })
    const compact = service({ auto: false }, ctx)
    const session = conversation(2)
    const nodes = session.surface.nodes

    await expect(compact.compactRegion(
      nodes[0]!,
      nodes[2]!,
      agent(session, MODEL),
    )).rejects.toThrow(/selected surface changed/)
  })

  it('records summarizer failures without mutating the surface', async () => {
    const compact = service()
    compact.error = new Error('summary unavailable')
    const session = conversation(2)
    const before = session.surface.nodes

    await expect(compact.compactRegion(
      before[0]!,
      before[2]!,
      agent(session, MODEL),
    )).rejects.toThrow('summary unavailable')
    expect(session.surface.nodes).toEqual(before)
    expect(session.events.findLast(event => event.type === 'compaction/end')?.data)
      .toMatchObject({ error: 'summary unavailable' })
  })

  it('stringifies non-Error failures in the durable end bracket', async () => {
    const compact = service()
    compact.error = 'plain failure'
    const session = conversation(2)
    const nodes = session.surface.nodes
    await expect(compact.compactRegion(
      nodes[0]!,
      nodes[2]!,
      agent(session, MODEL),
    )).rejects.toBe('plain failure')
    expect(session.events.findLast(event => event.type === 'compaction/end')?.data)
      .toMatchObject({ error: 'plain failure' })
  })

  it('tolerates concurrent log-only appends while the selected surface is stable', async () => {
    const compact = service()
    const session = conversation(2)
    compact.mutateDuringSummary = () => {
      session.append('request/header', {
        header: { config: { provider: MODEL, model: MODEL } },
        reason: 'change',
      })
    }
    const nodes = session.surface.nodes

    await expect(compact.compactRegion(
      nodes[0]!,
      nodes[2]!,
      agent(session, MODEL),
    )).resolves.toMatchObject({ shadowedSeqs: nodes.slice(0, 3) })
    expect(session.events.some(event => event.type === 'compaction/summary')).toBe(true)
  })

  it('rejects concurrent surface appends before committing the replacement', async () => {
    const compact = service()
    const session = conversation(2)
    compact.mutateDuringSummary = () => {
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'concurrent surface mutation' }],
        source: { kind: 'plugin', plugin: 'test' },
      }), { surfaceOp: 'append' })
    }
    const nodes = session.surface.nodes

    await expect(compact.compactRegion(
      nodes[0]!,
      nodes[2]!,
      agent(session, MODEL),
    )).rejects.toThrow(/session surface changed/)
    expect(session.events.some(event => event.type === 'compaction/summary')).toBe(false)
  })

  it('rejects a non-shrinking framed summary under the conversation meter', async () => {
    const compact = service()
    compact.summary = Array.from({ length: 100 }, (_, index) => ({
      type: 'text',
      text: `verbose ${index}`,
    }))
    const session = conversation(2)
    const nodes = session.surface.nodes

    await expect(compact.compactRegion(
      nodes[0]!,
      nodes[2]!,
      agent(session, MODEL),
    )).rejects.toThrow(/summary is not smaller/)
    expect(session.events.some(event => event.type === 'compaction/summary')).toBe(false)
  })

  it('lets a model-independent custom summarizer compact without a conversation model', async () => {
    const compact = service()
    const session = Session.create(SessionId('model-less-region'))
    session.append('turn/start', { turn: 1 })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'history '.repeat(100) }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('assistant/message', {
      turn: 1,
      step: 1,
      message: createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'answer '.repeat(100) }],
        source: {
          kind: 'model',
          ...{ provider: 'historical', model: 'historical' },
        },
      }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    const nodes = session.surface.nodes
    await expect(compact.compactRegion(
      nodes[0]!,
      nodes[1]!,
      agent(session),
    )).resolves.toMatchObject({ shadowedSeqs: [nodes[0]!, nodes[1]!] })
  })
})

/** A summarizer failure as the default summarizer rethrows a context-window rejection. */
function contextOverflow(): Error {
  return Object.assign(new Error('request exceeds the available context size'), {
    code: CONTEXT_WINDOW_EXCEEDED_CODE,
  })
}

/** Summary model whose requests overflow above `maxMessages` replayed messages. */
class SummaryWindowAdapter extends LlmAdapter {
  readonly requests: number[] = []

  constructor(private readonly maxMessages: number) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 100_000 } })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options.messages.length)
    if (options.messages.length > this.maxMessages) {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: 'request exceeds the available context size', code: CONTEXT_WINDOW_EXCEEDED_CODE },
        },
      }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'checkpoint' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('summary requests that exceed the context window', () => {
  it('retries an automatic summary over the first half of its balanced span', async () => {
    const compact = service()
    compact.mutateDuringSummary = () => {
      compact.error = compact.calls.length === 1 ? contextOverflow() : undefined
    }
    const session = conversation(4)
    const before = [...session.surface.nodes]

    const result = await compactIfNeeded(compact, session, 'context-overflow')

    expect(compact.calls).toHaveLength(2)
    const firstSpan = before.slice(0, compact.calls[0]!.input.messages.length)
    const halfSpan = firstSpan.slice(0, Math.ceil(firstSpan.length / 2))
    expect(compact.calls[1]!.input.messages).toHaveLength(halfSpan.length)
    expect(result?.shadowedSeqs).toEqual(halfSpan)
    expect(session.events.findLast(event => event.type === 'compaction/summary')?.data)
      .toMatchObject({ shadowedSeqs: halfSpan })
    expect(session.events.filter(event => event.type === 'compaction/start')).toHaveLength(1)
    expect(session.events.findLast(event => event.type === 'compaction/end')?.data).not.toHaveProperty('error')
    expect(session.surface.nodes).toEqual([session.surface.nodes[0]!, ...before.slice(halfSpan.length)])
  })

  it('halves the span through the default summarizer until its request fits', async () => {
    const ctx = new Context()
    void new LlmRuntime(ctx)
    void new TokenMeter(ctx)
    const adapter = new SummaryWindowAdapter(3)
    ctx.llm.registerAdapter([MODEL], adapter)
    const compact = new BasicCompactionEngine(ctx, { auto: false })
    const session = conversation(6)

    const result = await compactIfNeeded(compact, session, 'context-overflow')

    // Each request replays the span plus the compaction instruction.
    expect(adapter.requests).toEqual([12, 7, 4, 3])
    expect(result?.shadowedSeqs).toHaveLength(2)
  })

  it('keeps the exact range of a direct compactRegion call', async () => {
    const compact = service()
    const overflow = contextOverflow()
    compact.error = overflow
    const session = conversation(2)
    const nodes = session.surface.nodes

    await expect(compact.compactRegion(nodes[0]!, nodes[2]!, agent(session, MODEL), SIGNAL))
      .rejects.toBe(overflow)
    expect(compact.calls).toHaveLength(1)
  })

  it('reports the overflow when the span holds a single balanced unit', async () => {
    const compact = service()
    const overflow = contextOverflow()
    compact.error = overflow
    const session = conversation(1)

    await expect(compactIfNeeded(compact, session, 'context-overflow')).rejects.toBe(overflow)
    expect(compact.calls).toHaveLength(1)
    expect(session.events.findLast(event => event.type === 'compaction/end')?.data)
      .toMatchObject({ error: 'request exceeds the available context size' })
  })

  it.each([
    ['an Error without the overflow code', new Error('summary unavailable')],
    ['a non-Error value', 'plain failure'],
    ['a null value', null],
  ])('does not retry %s', async (_label, failure) => {
    const compact = service()
    compact.error = failure

    await expect(compactIfNeeded(compact, conversation(4), 'context-overflow')).rejects.toBe(failure)
    expect(compact.calls).toHaveLength(1)
  })

  it('does not retry once the turn is cancelled', async () => {
    const compact = service()
    const controller = new AbortController()
    const overflow = contextOverflow()
    compact.mutateDuringSummary = () => {
      compact.error = overflow
      controller.abort()
    }
    const session = conversation(4)

    await expect(compact.compactIfNeeded(agent(session, MODEL), 'context-overflow', controller.signal))
      .rejects.toBe(overflow)
    expect(compact.calls).toHaveLength(1)
  })

  it('rejects the retry when the surface changed during the failed summary', async () => {
    const compact = service()
    const session = conversation(4)
    compact.mutateDuringSummary = () => {
      compact.error = contextOverflow()
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'concurrent surface mutation' }],
        source: { kind: 'plugin', plugin: 'test' },
      }), { surfaceOp: 'append' })
    }

    await expect(compactIfNeeded(compact, session, 'context-overflow')).rejects.toThrow(/session surface changed/)
    expect(compact.calls).toHaveLength(1)
    expect(session.events.some(event => event.type === 'compaction/summary')).toBe(false)
  })
})

class ScriptedAdapter extends LlmAdapter {
  lastOptions: GenerateOptions | undefined
  usage: TokenUsage | undefined

  constructor(
    private readonly blocks: readonly ContentBlock[],
    private readonly finish: (StreamChunk & { type: 'finish' })['reason'] = { kind: 'stop' },
  ) {
    super()
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.lastOptions = options
    for (const [index, block] of this.blocks.entries()) {
      yield { type: 'block-start', index, blockType: block.type }
      if (block.type === 'text') {
        yield { type: 'text-delta', index, text: block.text }
      } else if (block.type === 'reasoning') {
        yield { type: 'reasoning-delta', index, text: block.text }
      } else {
        yield { type: 'block-end', index, block }
      }
    }
    if (this.usage !== undefined) yield { type: 'usage', usage: this.usage }
    yield { type: 'finish', reason: this.finish }
  }
}

class ExposedCompactionEngine extends BasicCompactionEngine {
  runSummarize(
    input: SummarizationInput,
    owner: Agent,
    signal?: AbortSignal,
  ): Promise<{
    summary: ContentBlock[]
    rawOutput?: ContentBlock[]
    provider: string
    model: string
    maxTokens?: number
    truncated?: boolean
    usage?: TokenUsage
    retainedSent?: true
  }> {
    return this.summarize(input, owner, signal)
  }
}

async function summarizerHarness(
  blocks: readonly ContentBlock[],
  finish?: (StreamChunk & { type: 'finish' })['reason'],
  model = MODEL,
  config: BasicCompactionConfig = { auto: false },
): Promise<{ ctx: Context; adapter: ScriptedAdapter; compact: ExposedCompactionEngine }> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  void new TokenMeter(ctx)
  const adapter = new ScriptedAdapter(blocks, finish)
  ctx.llm.registerAdapter([model], adapter)
  const compact = new ExposedCompactionEngine(ctx, config)
  return { ctx, adapter, compact }
}

describe('default one-shot summarizer', () => {
  it('requires complete raw output when a subclass marks one local LLM stream call', () => {
    expectTypeOf<{
      summary: ContentBlock[]
      llmStreamCall: true
      provider: string
      model: string
    }>().not.toExtend<SummaryResult>()
  })

  it('uses configured model/default cap, forwards cancellation, and keeps only safe text', async () => {
    const { adapter, compact } = await summarizerHarness([
      { type: 'reasoning', text: 'private' },
      { type: 'text', text: 'public summary' },
      { type: 'tool-call', id: CallId('unexpected'), name: 'x', arguments: '{}' },
    ], undefined, MODEL, {
      auto: false,
      summarizationProvider: MODEL,
      summarizationModel: MODEL,
      maxTokens: 321,
    })
    const session = conversation(1)
    adapter.usage = { inputTokens: 12, outputTokens: 3 }
    const output = await compact.runSummarize(promptInput('transcript'), agent(session, 'fallback'), SIGNAL)

    expect(output).toEqual({
      summary: [{ type: 'text', text: 'public summary' }],
      rawOutput: [
        { type: 'reasoning', text: 'private' },
        { type: 'text', text: 'public summary' },
        { type: 'tool-call', id: CallId('unexpected'), name: 'x', arguments: '{}' },
      ],
      llmStreamCall: true,
      provider: MODEL,
      model: MODEL,
      maxTokens: 321,
      usage: adapter.usage,
    })
    expect(adapter.lastOptions).toMatchObject({
      provider: MODEL,
      model: MODEL,
      maxTokens: 321,
      signal: SIGNAL,
      sessionId: session.id,
      purpose: 'compaction',
    })
    const instruction = adapter.lastOptions?.messages.at(-1)?.content[0]
    expect(instruction?.type === 'text' ? instruction.text : '').toContain('## Primary Request and Intent')
  })

  it('replays the conversation prefix and appends the instruction as the final message', async () => {
    const { adapter, compact } = await summarizerHarness([{ type: 'text', text: 'summary' }])
    const tools = [{ name: 'do_thing', description: 'd', parameters: { type: 'object' } }]
    const prefix: Message = createUserMessage({
      content: [
        { type: 'text', text: 'earlier turn' },
        {
          type: 'image',
          attachment: {
            attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
            mediaType: 'image/png',
            bytes: 1,
            width: 1,
            height: 1,
          },
        },
      ],
      source: { kind: 'plugin', plugin: 'test' },
    })
    await compact.runSummarize({
      system: 'REPLAYED SYSTEM',
      tools,
      messages: [prefix],
    }, agent(conversation(1), MODEL))

    expect(adapter.lastOptions?.system).toBe('REPLAYED SYSTEM')
    expect(adapter.lastOptions?.tools).toEqual(tools)
    const messages = adapter.lastOptions?.messages ?? []
    expect(messages[0]).toEqual(prefix)
    const last = messages.at(-1)?.content[0]
    const lastText = last?.type === 'text' ? last.text : ''
    expect(lastText).toContain('Write concise English engineering prose.')
    expect(lastText).toContain('numeric values, function signatures, and syntax fragments.')
    expect(lastText).toContain('## Primary Request and Intent')
  })

  it('states the budget of the routed model in the instruction it sends', async () => {
    const lastText = (adapter: ScriptedAdapter): string => {
      const block = adapter.lastOptions?.messages.at(-1)?.content[0]
      return block?.type === 'text' ? block.text : ''
    }
    const input = { messages: promptInput('summarized span').messages }

    const byDefault = await summarizerHarness([{ type: 'text', text: 'summary' }])
    await byDefault.compact.runSummarize(input, agent(conversation(1), MODEL))
    expect(lastText(byDefault.adapter)).toContain('Length budget: about 4000 words for the whole checkpoint')

    const serviceWide = await summarizerHarness([{ type: 'text', text: 'summary' }], undefined, MODEL, {
      auto: false,
      checkpointWordBudget: 1_200,
    })
    await serviceWide.compact.runSummarize(input, agent(conversation(1), MODEL))
    expect(lastText(serviceWide.adapter)).toContain('Length budget: about 1200 words for the whole checkpoint')
    // An exact-model policy for the routed target can lift the budget entirely.
    const exactModel = await summarizerHarness([{ type: 'text', text: 'summary' }], undefined, MODEL, {
      auto: false,
      checkpointWordBudget: 1_200,
      modelPolicies: [{ provider: MODEL, model: MODEL, checkpointWordBudget: 0 }],
    })
    await exactModel.compact.runSummarize(input, agent(conversation(1), MODEL))
    expect(lastText(exactModel.adapter)).toContain('## Primary Request and Intent')
    expect(lastText(exactModel.adapter)).not.toContain('Length budget')
  })

  it('places retained messages between the span and an instruction that names them', async () => {
    const { adapter, compact } = await summarizerHarness([{ type: 'text', text: 'summary' }])
    const span = promptInput('summarized span').messages[0]!
    const retained = promptInput('retained tail').messages[0]!
    const lastText = (): string => {
      const block = adapter.lastOptions?.messages.at(-1)?.content[0]
      return block?.type === 'text' ? block.text : ''
    }

    const withTail = await compact.runSummarize({ messages: [span], retained: [retained] }, agent(conversation(1), MODEL))
    expect(adapter.lastOptions?.messages.slice(0, 2)).toEqual([span, retained])
    expect(adapter.lastOptions?.messages).toHaveLength(3)
    expect(lastText()).toContain('(1 in total) stay in the conversation verbatim')
    expect(withTail.retainedSent).toBe(true)

    const spanOnly = await compact.runSummarize({ messages: [span] }, agent(conversation(1), MODEL))
    expect(adapter.lastOptions?.messages).toHaveLength(2)
    expect(lastText()).not.toContain('stay in the conversation verbatim')
    expect(spanOnly).not.toHaveProperty('retainedSent')
  })

  it('applies the routed model policy without changing the replayed prefix', async () => {
    const { ctx, compact } = await summarizerHarness(
      [{ type: 'text', text: 'unused default summary' }],
      undefined,
      MODEL,
      {
        auto: false,
        maxTokens: 111,
        modelPolicies: [{
          provider: MODEL,
          model: MODEL,
          summarizationProvider: 'policy-summary',
          summarizationModel: 'policy-summary',
          maxTokens: 222,
        }],
      },
    )
    const policyAdapter = new ScriptedAdapter([{ type: 'text', text: 'policy summary' }])
    ctx.llm.registerAdapter(['policy-summary'], policyAdapter)
    const prefix: Message = createUserMessage({
      content: [{ type: 'text', text: 'warm prefix' }],
      source: { kind: 'plugin', plugin: 'test' },
    })

    const output = await compact.runSummarize({
      system: 'WARM SYSTEM',
      messages: [prefix],
    }, agent(conversation(1), 'fallback'))

    expect(output).toMatchObject({
      provider: 'policy-summary',
      model: 'policy-summary',
      maxTokens: 222,
    })
    expect(policyAdapter.lastOptions).toMatchObject({
      provider: 'policy-summary',
      model: 'policy-summary',
      maxTokens: 222,
      system: 'WARM SYSTEM',
    })
    expect(policyAdapter.lastOptions?.messages[0]).toEqual(prefix)
  })

  it('resolves the latest routed provider/model before the AgentOptions pair', async () => {
    const { adapter, compact } = await summarizerHarness([{ type: 'text', text: 'summary' }], undefined, 'routed')
    const session = conversation(1)
    session.append('request/header', {
      header: { config: { provider: 'routed', model: 'routed' } },
      reason: 'initial',
    })
    const output = await compact.runSummarize(promptInput('history'), agent(session, 'fallback'))
    expect(output.provider).toBe('routed')
    expect(output.model).toBe('routed')
    expect(adapter.lastOptions?.provider).toBe('routed')
    expect(adapter.lastOptions?.model).toBe('routed')
  })

  it('records the model actually dispatched after one-shot stream routing', async () => {
    const { ctx, compact } = await summarizerHarness([{ type: 'text', text: 'unused' }])
    const routedAdapter = new ScriptedAdapter([{ type: 'text', text: 'routed summary' }])
    ctx.llm.registerAdapter(['routed-summary-provider'], routedAdapter)
    ctx.on('llm/stream', (options, next) => {
      options.provider = 'routed-summary-provider'
      options.model = 'routed-summary-model'
      return next()
    })

    const session = conversation(3, 'large history '.repeat(500))
    const nodes = session.surface.nodes
    await compact.compactRegion(nodes[0]!, nodes[3]!, agent(session, MODEL), SIGNAL)
    expect(session.events.findLast(event => event.type === 'compaction/summary')?.data).toMatchObject({
      summary: [{ type: 'text', text: 'routed summary' }],
      llmStreamCall: true,
      provider: 'routed-summary-provider',
      model: 'routed-summary-model',
    })
    expect(routedAdapter.lastOptions?.provider).toBe('routed-summary-provider')
    expect(routedAdapter.lastOptions?.model).toBe('routed-summary-model')
  })

  it('fails clearly when no complete summarization target can be resolved', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    void new TokenMeter(ctx)
    const compact = new ExposedCompactionEngine(ctx, { auto: false })
    await expect(compact.runSummarize(promptInput('history'), agent(Session.create(SessionId('model-less')))))
      .rejects.toThrow(/no provider\/model available for summarization/)
  })

  it('uses a complete AgentOptions target when no durable route exists', async () => {
    const { adapter, compact } = await summarizerHarness([{ type: 'text', text: 'summary' }])
    const session = Session.create(SessionId('headerless-summary'))

    await expect(compact.runSummarize(promptInput('history'), agent(session, MODEL))).resolves.toMatchObject({
      provider: MODEL,
      model: MODEL,
    })
    expect(adapter.lastOptions).toMatchObject({ provider: MODEL, model: MODEL })
  })

  it.each([
    { provider: '', model: MODEL },
    { provider: MODEL },
    { provider: MODEL, model: '' },
  ])('rejects incomplete AgentOptions target %#', async (options) => {
    const { compact } = await summarizerHarness([{ type: 'text', text: 'unused' }])
    const owner = {
      session: Session.create(SessionId(`incomplete-${String(options.model)}`)),
      options,
    } as Agent
    await expect(compact.runSummarize(promptInput('history'), owner))
      .rejects.toThrow(/no provider\/model available for summarization/)
  })

  it.each([
    [{ kind: 'error', failure: { message: 'provider failed', code: 'PROVIDER' } }, 'PROVIDER', /provider failed/],
    [{ kind: 'error', failure: { message: 'opaque', code: 'UNKNOWN' } }, 'UNKNOWN', /opaque/],
    [{ kind: 'aborted', failure: { message: 'summarization aborted', code: 'ABORTED' } }, 'ABORTED', /aborted/],
    // The cap is only terminal when it left no summary text at all.
    [{ kind: 'max-tokens' }, 'MAX_TOKENS', /token cap before emitting any summary text/],
  ] as Array<[(StreamChunk & { type: 'finish' })['reason'], string | undefined, RegExp]>) (
    'rejects terminal finish %#',
    async (finish, code, pattern) => {
      const { compact } = await summarizerHarness([], finish)
      let thrown: unknown
      try {
        await compact.runSummarize(promptInput('history'), agent(conversation(1), MODEL))
      } catch (error: unknown) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(Error)
      expect((thrown as Error).message).toMatch(pattern)
      expect((thrown as Error & { code?: string }).code).toBe(code)
    },
  )

  it('keeps a cap-truncated summary that still carries text, and marks it', async () => {
    const { compact } = await summarizerHarness(
      [{ type: 'reasoning', text: 'long private thinking' }, { type: 'text', text: '## Primary Request' }],
      { kind: 'max-tokens' },
    )
    const output = await compact.runSummarize(promptInput('history'), agent(conversation(1), MODEL))

    expect(output.truncated).toBe(true)
    expect(output.summary).toEqual([{ type: 'text', text: '## Primary Request' }])
  })

  it('frames a truncated checkpoint with its partial-record notice', () => {
    const framed = frameSummary([{ type: 'text', text: '## Primary Request' }], true)
    const complete = frameSummary([{ type: 'text', text: '## Primary Request' }])

    const notice = framed.at(-2)
    expect(notice?.type === 'text' && notice.text).toMatch(/cut short/)
    expect(complete).toHaveLength(3)
  })

  it('rejects empty or reasoning-only successful output', async () => {
    const { compact } = await summarizerHarness([{ type: 'reasoning', text: 'private' }])
    await expect(compact.runSummarize(promptInput('history'), agent(conversation(1), MODEL)))
      .rejects.toThrow(/no text summary content/)
  })

  it('rejects image summary output instead of silently dropping it', async () => {
    const { compact } = await summarizerHarness([
      {
        type: 'image',
        attachment: {
          attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`),
          mediaType: 'image/png',
          bytes: 1,
          width: 1,
          height: 1,
        },
      },
      { type: 'text', text: 'partial summary' },
    ])
    await expect(compact.runSummarize(promptInput('history'), agent(conversation(1), MODEL)))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
  })

  it('rejects image summary output nested in a tool result', async () => {
    const { compact } = await summarizerHarness([{
      type: 'tool-result',
      toolCallId: CallId('summary-tool'),
      content: [{
        type: 'image',
        attachment: {
          attachmentId: AttachmentId(`sha256:${'c'.repeat(64)}`),
          mediaType: 'image/png',
          bytes: 1,
          width: 1,
          height: 1,
        },
      }],
    }])
    await expect(compact.runSummarize(promptInput('history'), agent(conversation(1), MODEL)))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_CONTENT' })
  })
})

describe('automatic listener and loader composition', () => {
  function preStep(ctx: Context, owner: Agent, signal = SIGNAL) {
    return agentEvents(ctx, owner).waterfall(
      'agent/pre-step', { messages: [], turn: 1, step: 1, signal },
      () => Promise.resolve({ kind: 'enter' as const, messages: [] }),
    )
  }

  function recover(
    ctx: Context,
    owner: Agent,
    error: Error & { code?: string },
    signal = SIGNAL,
    next: () => Promise<RequestErrorAction> = () => Promise.resolve(undefined),
  ): Promise<boolean> {
    const failure: LlmFailure = { message: error.message, code: error.code ?? 'UNKNOWN' }
    const turn = owner.session.events.findLast(event => event.type === 'turn/start')?.data.turn ?? 1
    return agentEvents(ctx, owner).waterfall(
      'agent/request-error',
      { turn, step: 1, provider: 'test', failure, retryPolicy: undefined, signal },
      next,
    ).then(action => action?.kind === 'retry')
  }

  function overflow(message = 'provider overflow'): Error & { code: string } {
    return Object.assign(new Error(message), { code: CONTEXT_WINDOW_EXCEEDED_CODE })
  }

  it('compacts before a step above threshold using the durable routed model and remains idle below it', async () => {
    const ctx = createContext()
    const compact = new TestCompactionEngine(ctx, {
      thresholdRatio: 0.5,
      retainTokens: 180,
    })
    const pressured = conversation(4)
    await preStep(ctx, agent(pressured, 'unconfigured-agent-fallback'))
    expect(pressured.events.some(event => event.type === 'compaction/summary')).toBe(true)

    const small = conversation(1)
    await preStep(ctx, agent(small, MODEL))
    expect(small.events.some(event => event.type === 'compaction/start')).toBe(false)
    expect(compact.calls).toHaveLength(1)
  })

  it('skips pre-step pressure when the step signal is already aborted', async () => {
    const ctx = createContext()
    const compact = new TestCompactionEngine(ctx, {
      thresholdRatio: 0.5,
      retainTokens: 180,
    })
    const pressured = conversation(4)
    const compactIfNeeded = vi.spyOn(compact, 'compactIfNeeded')

    await expect(preStep(ctx, agent(pressured, MODEL), AbortSignal.abort('step aborted')))
      .resolves.toEqual({ kind: 'enter', messages: [] })

    expect(compactIfNeeded).not.toHaveBeenCalled()
    expect(pressured.events.some(event => event.type === 'compaction/start')).toBe(false)
  })

  it('warns and continues after operational failures, including non-Errors', async () => {
    const ctx = createContext()
    const warnings: string[] = []
    ctx.logger.warn = ((message: string) => void warnings.push(message)) as typeof ctx.logger.warn
    const compact = new TestCompactionEngine(ctx, {
      thresholdRatio: 0.5,
      retainTokens: 180,
    })
    compact.error = 'temporary failure'
    const session = conversation(4)

    await expect(preStep(ctx, agent(session, MODEL))).resolves.toEqual({ kind: 'enter', messages: [] })
    expect(warnings).toContainEqual(expect.stringContaining('temporary failure'))
    expect(session.events.some(event => event.type === 'compaction/summary')).toBe(false)
  })

  it('stops requesting a summary at every step once three steps in a row have failed', async () => {
    const ctx = createContext()
    const warnings: string[] = []
    ctx.logger.warn = ((message: string) => void warnings.push(message)) as typeof ctx.logger.warn
    const compact = new TestCompactionEngine(ctx, {
      thresholdRatio: 0.5,
      retainTokens: 180,
    })
    compact.error = new Error('summary unavailable')
    const session = conversation(4)
    const owner = agent(session, MODEL)

    for (let step = 0; step < 5; step += 1) {
      await expect(preStep(ctx, owner)).resolves.toEqual({ kind: 'enter', messages: [] })
    }

    // Three failed requests, then two steps that continue the turn without one.
    expect(compact.calls).toHaveLength(3)
    expect(warnings.filter(message => message.startsWith('step compaction failed'))).toHaveLength(3)
    expect(warnings.filter(message => message.startsWith('step compaction is paused'))).toEqual([
      'step compaction is paused after 3 consecutive failures until a compaction succeeds or the model changes',
    ])
    expect(session.events.some(event => event.type === 'compaction/summary')).toBe(false)
  })

  it('warns once per routed target when proactive pressure has no context metadata', async () => {
    const ctx = createContext()
    const warnings: string[] = []
    ctx.logger.warn = ((message: string) => void warnings.push(message)) as typeof ctx.logger.warn
    vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation((provider, model) => Promise.resolve({
      provider,
      id: model,
      name: model,
    }))
    void new TestCompactionEngine(ctx, {
      thresholdRatio: 0.5,
      retainTokens: 180,
    })
    const session = conversation(4)

    await preStep(ctx, agent(session, MODEL))
    await preStep(ctx, agent(session, MODEL))

    expect(warnings).toEqual([
      expect.stringContaining(`no context capacity for ${MODEL}/${MODEL}`),
    ])
    // The failure happened before any bracket opened, so the process log was
    // its only trace; it is now recorded once in the session for the UI.
    const brackets = session.events.filter(event => event.type === 'compaction/start' || event.type === 'compaction/end')
    expect(brackets).toHaveLength(2)
    expect(brackets[1]).toMatchObject({
      type: 'compaction/end',
      // Enclosed by the open turn the pre-step runs in.
      data: { turn: 5, error: expect.stringContaining('no context capacity') as string },
    })
  })

  it('never opens a failure bracket on top of an unmatched compaction/start', async () => {
    // An orphan start is the intentional busy signal of a compaction that
    // died mid-flight; a synthetic bracket on top would either trip the
    // compaction invariant or hide the orphan from the next entry check.
    const ctx = createContext()
    ctx.logger.warn = (() => undefined) as typeof ctx.logger.warn
    void new TestCompactionEngine(ctx, { thresholdRatio: 0.5, retainTokens: 180 })
    const session = conversation(4)
    session.append('compaction/start', { compactionId: CompactionId('orphan'), turn: null })

    await expect(preStep(ctx, agent(session, MODEL))).resolves.toEqual({ kind: 'enter', messages: [] })
    const brackets = session.events.filter(event => event.type === 'compaction/start' || event.type === 'compaction/end')
    expect(brackets.map(event => event.type)).toEqual(['compaction/start'])
  })

  it('records a pre-bracket failure once per cause and leaves in-bracket failures to their own bracket', async () => {
    const ctx = createContext()
    ctx.logger.warn = (() => undefined) as typeof ctx.logger.warn
    const meter = ctx.tokenMeter
    const measure = meter.measure.bind(meter)
    let failing = true
    meter.measure = (session) => {
      if (failing) throw new Error('meter exploded')
      return measure(session)
    }
    const compact = new TestCompactionEngine(ctx, { thresholdRatio: 0.5, retainTokens: 180 })
    const session = conversation(4)

    await preStep(ctx, agent(session, MODEL))
    await preStep(ctx, agent(session, MODEL))
    const recorded = () => session.events.filter(event => event.type === 'compaction/end')
    expect(recorded()).toHaveLength(1)
    expect(recorded()[0]).toMatchObject({ data: { error: expect.stringContaining('meter exploded') as string } })

    // An in-bracket failure already closes its own bracket: no duplicate.
    failing = false
    compact.error = 'temporary failure'
    await preStep(ctx, agent(session, MODEL))
    expect(recorded()).toHaveLength(2)
    expect(recorded()[1]).toMatchObject({ data: { error: expect.stringContaining('temporary failure') as string } })
  })

  it('warns once per routed target when absolute retention exceeds its resolved threshold', async () => {
    const ctx = createContext()
    const warnings: string[] = []
    ctx.logger.warn = ((message: string) => void warnings.push(message)) as typeof ctx.logger.warn
    void new TestCompactionEngine(ctx, {
      thresholdRatio: 0.5,
      retainTokens: 500,
    })
    const session = conversation(4)

    await preStep(ctx, agent(session, MODEL))
    await preStep(ctx, agent(session, MODEL))

    expect(warnings).toEqual([
      expect.stringContaining('retainTokens (500) must be less than threshold tokens 500'),
    ])
  })

  it('force-compacts below normal pressure for canonical overflow and retries only after replacement', async () => {
    const ctx = createContext(10_000)
    void new TestCompactionEngine(ctx, {
      thresholdRatio: 1,
      retainTokens: 900,
    })
    const session = conversation(3)
    const beforeGeneration = session.surface.replaceGeneration
    const retainedSeq = session.surface.nodes.at(-1)!
    const threshold = 10_000
    expect(ctx.tokenMeter.measure(session).totalTokens).toBeLessThan(threshold)
    const decision = await recover(ctx, agent(session, 'unconfigured-agent-fallback'), overflow())

    expect(decision).toBe(true)
    expect(session.surface.replaceGeneration).toBe(beforeGeneration + 1)
    expect(session.events.some(event => event.type === 'compaction/summary')).toBe(true)
    expect(session.surface.nodes).toContain(retainedSeq)
  })

  it('authorizes overflow retry when pruning alone advances an indivisible surface', async () => {
    const ctx = createContext(10_000)
    void new ToolResultPruner(ctx, {
      thresholdChars: 100,
      headChars: 20,
      tailChars: 10,
    })
    const compact = new TestCompactionEngine(ctx, {
      thresholdRatio: 1,
      retainTokens: 900,
    })
    const session = oversizedToolResult()

    expect(await recover(ctx, agent(session, MODEL), overflow())).toBe(true)
    expect(session.surface.replaceGeneration).toBe(1)
    expect(session.events.some(event => event.type === 'compaction/summary')).toBe(false)
    expect(compact.calls).toHaveLength(0)
  })

  it('continues overflow recovery with summarization on the pruned surface', async () => {
    const ctx = createContext(10_000)
    void new ToolResultPruner(ctx, {
      thresholdChars: 100,
      headChars: 20,
      tailChars: 10,
    })
    const compact = new TestCompactionEngine(ctx, {
      thresholdRatio: 1,
      retainTokens: 900,
    })
    const session = toolConversation()

    expect(await recover(ctx, agent(session, MODEL), overflow())).toBe(true)
    expect(session.events.some(event => event.type === 'compaction/summary')).toBe(true)
    expect(compact.calls).toHaveLength(1)
    expect(summarizedText(compact.calls[0]!.input)).toContain('tool result middle pruned')
  })

  it('retries from a durable prune when later overflow summarization throws', async () => {
    const ctx = createContext(10_000)
    const warnings: string[] = []
    ctx.logger.warn = ((message: string) => void warnings.push(message)) as typeof ctx.logger.warn
    void new ToolResultPruner(ctx, {
      thresholdChars: 100,
      headChars: 20,
      tailChars: 10,
    })
    const compact = new TestCompactionEngine(ctx, {
      thresholdRatio: 1,
      retainTokens: 900,
    })
    compact.error = new Error('summary unavailable after prune')
    const session = oversizedToolResult(3_000, true)

    expect(await recover(ctx, agent(session, MODEL), overflow())).toBe(true)
    expect(session.surface.replaceGeneration).toBe(1)
    expect(session.events.filter(event => event.type === 'tool/result')).toHaveLength(2)
    expect(session.events.findLast(event => event.type === 'compaction/end')?.data)
      .toMatchObject({ error: 'summary unavailable after prune' })
    expect(warnings).toContainEqual(expect.stringContaining('retrying from the replacement surface'))
  })

  it('lets cancellation win when summary throws after a durable prune', async () => {
    const ctx = createContext(10_000)
    const controller = new AbortController()
    void new ToolResultPruner(ctx, {
      thresholdChars: 100,
      headChars: 20,
      tailChars: 10,
    })
    const compact = new TestCompactionEngine(ctx, {
      thresholdRatio: 1,
      retainTokens: 900,
    })
    compact.mutateDuringSummary = () => { controller.abort('cancelled during summary') }
    compact.error = new Error('summary cancelled after prune')
    const session = oversizedToolResult(3_000, true)

    expect(await recover(ctx, agent(session, MODEL), overflow(), controller.signal)).toBe(false)
    expect(session.surface.replaceGeneration).toBe(1)
  })

  it('preserves the newest whole tool-call/result pair during forced overflow compaction', async () => {
    const ctx = createContext()
    void new TestCompactionEngine(ctx, {
      thresholdRatio: 1,
      retainTokens: 90,
    })
    const session = toolConversation()
    const newestAssistant = session.surface.nodes.at(-2)!
    const newestResult = session.surface.nodes.at(-1)!

    expect(await recover(ctx, agent(session, MODEL), overflow())).toBe(true)
    const currentAssistant = session.surface.nodes.find(node => node === newestAssistant)
    const currentResult = session.surface.nodes.find(node => node === newestResult)
    expect(currentAssistant).toBeDefined()
    expect(currentResult).toBeDefined()
    expect(toolPairingBalancedBefore(session, currentAssistant!)).toBe(true)
    expect(toolPairingBalancedAfter(session, currentResult!)).toBe(true)
  })

  it('does not retry when a backend reports success without replacing the surface', async () => {
    const ctx = createContext()
    const compact = new TestCompactionEngine(ctx)
    const session = conversation(2)
    const fakeResult: CompactionResult = {
      compactionId: CompactionId('fake-compaction'),
      startSeq: 1,
      summarySeq: 2,
      endSeq: 3,
      summary: [{ type: 'text', text: 'fake' }],
      shadowedRange: { start: 1, end: 2 },
      shadowedSeqs: [1, 2],
      shadowedTokenCount: 10,
    }
    vi.spyOn(compact, 'compactIfNeeded').mockResolvedValue(fakeResult)

    expect(await recover(ctx, agent(session, MODEL), overflow())).toBe(false)
    expect(session.surface.replaceGeneration).toBe(0)
  })

  it('delegates downstream exactly once when no replacement is available', async () => {
    const ctx = createContext()
    const compact = new TestCompactionEngine(ctx)
    vi.spyOn(compact, 'compactIfNeeded').mockResolvedValue(null)
    const downstream = new Error('downstream recovery failed')
    let calls = 0

    await expect(recover(
      ctx,
      agent(conversation(2), MODEL),
      overflow(),
      SIGNAL,
      () => {
        calls += 1
        return Promise.reject(downstream)
      },
    )).rejects.toBe(downstream)
    expect(calls).toBe(1)
  })

  it('preserves the original provider error when recovery throws', async () => {
    const ctx = createContext()
    const warnings: string[] = []
    ctx.logger.warn = ((message: string) => void warnings.push(message)) as typeof ctx.logger.warn
    const compact = new TestCompactionEngine(ctx)
    compact.error = new Error('summary unavailable')
    const original = overflow('original provider overflow')

    expect(await recover(ctx, agent(conversation(3), MODEL), original)).toBe(false)
    expect(original).toMatchObject({
      message: 'original provider overflow',
      code: CONTEXT_WINDOW_EXCEEDED_CODE,
    })
    expect(warnings).toContainEqual(expect.stringContaining('preserving the original request error'))
  })

  it('delegates once when overflow recovery throws a non-Error value', async () => {
    const ctx = createContext()
    const warnings: string[] = []
    ctx.logger.warn = ((message: string) => void warnings.push(message)) as typeof ctx.logger.warn
    const compact = new TestCompactionEngine(ctx)
    compact.error = 'non-error recovery failure'
    const session = conversation(3)
    const generation = session.surface.replaceGeneration
    const original = overflow('original provider failure')
    let delegations = 0

    const decision = await recover(ctx, agent(session, MODEL), original, SIGNAL, () => {
      delegations += 1
      return Promise.resolve(undefined)
    })

    expect(decision).toBe(false)
    expect(delegations).toBe(1)
    expect(session.surface.replaceGeneration).toBe(generation)
    expect(original).toMatchObject({
      message: 'original provider failure',
      code: CONTEXT_WINDOW_EXCEEDED_CODE,
    })
    expect(warnings).toContainEqual(expect.stringContaining('non-error recovery failure'))
  })

  it('recovers an overflow for an unlisted routed model', async () => {
    const ctx = createContext()
    void new TestCompactionEngine(ctx)
    const session = conversation(2)
    session.append('request/header', {
      header: { config: { provider: 'unknown-routed-provider', model: 'unknown-routed-model' } },
      reason: 'resume',
    })
    expect(await recover(ctx, agent(session, MODEL), overflow('unlisted-model overflow')))
      .toBe(true)
  })

  it('delegates canonical overflow when no durable routed target exists', async () => {
    const ctx = createContext()
    void new TestCompactionEngine(ctx)
    const session = Session.create(SessionId('headerless-overflow'))
    session.append('turn/start', {
      turn: 1,
    })

    await expect(recover(ctx, agent(session, MODEL), overflow())).resolves.toBe(false)
  })

  it('honors retry caps and ignores non-context failures', async () => {
    const ctx = createContext()
    const compact = new TestCompactionEngine(ctx, { maxOverflowRetries: 1 })
    const compactSpy = vi.spyOn(compact, 'compactIfNeeded')
    const owner = agent(conversation(3), MODEL)
    expect(await recover(ctx, owner, Object.assign(new Error('rate limit'), { code: 'RATE_LIMIT' })))
      .toBe(false)
    expect(await recover(ctx, owner, overflow())).toBe(true)
    compactSpy.mockClear()
    expect(await recover(ctx, owner, overflow())).toBe(false)
    expect(compactSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['a model response', (ctx: Context, owner: Agent) => {
      const response = owner.session.events.findLast(event => event.type === 'assistant/message')!
      ctx.emit('session/event', owner.session, response)
    }],
    ['the agent going idle', (ctx: Context, owner: Agent) => {
      ctx.emit('agent/status', { agent: owner, status: 'idle' })
    }],
  ])('starts a fresh overflow budget after %s', async (_reset, reset) => {
    const ctx = createContext()
    const compact = new TestCompactionEngine(ctx, { maxOverflowRetries: 1 })
    const compactSpy = vi.spyOn(compact, 'compactIfNeeded')
    const owner = agent(conversation(3), MODEL)
    expect(await recover(ctx, owner, overflow())).toBe(true)
    expect(await recover(ctx, owner, overflow())).toBe(false)
    expect(compactSpy).toHaveBeenCalledTimes(1)

    reset(ctx, owner)
    await recover(ctx, owner, overflow())
    expect(compactSpy).toHaveBeenCalledTimes(2)
  })

  it('keeps the spent overflow budget across unrelated session events and statuses', async () => {
    const ctx = createContext()
    const compact = new TestCompactionEngine(ctx, { maxOverflowRetries: 1 })
    const compactSpy = vi.spyOn(compact, 'compactIfNeeded')
    const owner = agent(conversation(3), MODEL)
    expect(await recover(ctx, owner, overflow())).toBe(true)

    const userMessage = owner.session.events.findLast(event => event.type === 'user/message')!
    ctx.emit('session/event', owner.session, userMessage)
    ctx.emit('agent/status', { agent: owner, status: 'running' })
    expect(await recover(ctx, owner, overflow())).toBe(false)
    expect(compactSpy).toHaveBeenCalledTimes(1)
  })

  it('applies the routed model override to the overflow retry cap', async () => {
    const ctx = createContext()
    const compact = new TestCompactionEngine(ctx, {
      maxOverflowRetries: 2,
      modelPolicies: [{
        provider: MODEL,
        model: MODEL,
        maxOverflowRetries: 1,
      }],
    })
    const compactSpy = vi.spyOn(compact, 'compactIfNeeded')
    const owner = agent(conversation(3), MODEL)

    expect(await recover(ctx, owner, overflow())).toBe(true)
    compactSpy.mockClear()
    expect(await recover(ctx, owner, overflow())).toBe(false)
    expect(compactSpy).not.toHaveBeenCalled()
  })

  it('does not retry when cancellation lands during an awaited compaction', async () => {
    const ctx = createContext()
    const compact = new TestCompactionEngine(ctx)
    const controller = new AbortController()
    compact.mutateDuringSummary = () => { controller.abort('cancelled during summary') }
    const session = conversation(3)
    const generation = session.surface.replaceGeneration

    expect(await recover(ctx, agent(session, MODEL), overflow(), controller.signal)).toBe(false)
    expect(session.surface.replaceGeneration).toBe(generation + 1)
  })

  it('maxOverflowRetries:0 disables recovery without disabling post-step pressure', async () => {
    const ctx = createContext()
    void new TestCompactionEngine(ctx, {
      maxOverflowRetries: 0,
      thresholdRatio: 0.5,
      retainTokens: 180,
    })
    const session = conversation(4)
    await preStep(ctx, agent(session, MODEL))
    const summaries = session.events.filter(event => event.type === 'compaction/summary').length
    expect(summaries).toBe(1)
    expect(await recover(ctx, agent(session, MODEL), overflow())).toBe(false)
    expect(session.events.filter(event => event.type === 'compaction/summary')).toHaveLength(summaries)
  })

  it('auto:false installs neither automatic listener', async () => {
    const ctx = createContext()
    void new TestCompactionEngine(ctx, {
      auto: false,
      thresholdRatio: 0.5,
      retainTokens: 180,
    })
    const session = conversation(4)
    await preStep(ctx, agent(session, MODEL))
    expect(session.events.some(event => event.type === 'compaction/start')).toBe(false)
    expect(await recover(ctx, agent(session, MODEL), overflow())).toBe(false)
  })

  it('loads and disposes the real zero-config service stack', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    const meterFiber = await ctx.plugin(TokenMeter)
    const compactFiber = await ctx.plugin(BasicCompactionEngine, { auto: false })

    expect(ctx.get('compaction')).toBeInstanceOf(BasicCompactionEngine)
    await compactFiber.dispose()
    expect(ctx.get('compaction')).toBeUndefined()
    await meterFiber.dispose()
    expect(ctx.get('tokenMeter')).toBeUndefined()
  })

  it('removes its automatic listener with the plugin fiber', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(TokenMeter)
    const fiber = await ctx.plugin(TestCompactionEngine, {
      thresholdRatio: 0.5,
      retainTokens: 180,
    })
    await fiber.dispose()

    const session = conversation(4)
    await preStep(ctx, agent(session, MODEL))
    expect(session.events.some(event => event.type === 'compaction/start')).toBe(false)
    expect(await recover(ctx, agent(session, MODEL), overflow())).toBe(false)
  })
})
