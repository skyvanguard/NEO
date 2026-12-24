/**
 * Default one-shot summarization and durable checkpoint framing.
 *
 * @module @neo/compaction-basic/summarizer
 */

import type { Context } from '@neo/cordis'
import { contentHasImage, createUserMessage, BlockAssembler, LlmError } from '@neo/llm'
import type {
  ContentBlock, FinishReason, GenerateOptions, Message, TokenUsage, ToolSchema,
} from '@neo/llm'
import type { Agent } from '@neo/agent'

interface SummaryConfig {
  readonly summarizationProvider: string
  readonly summarizationModel: string
  readonly maxTokens: number
  /** Domain-specific preservation guidance appended to the checkpoint instruction; empty for the generic checkpoint. */
  readonly checkpointGuidance: string
  /** Words the checkpoint instruction asks the summary to stay within; `0` states no budget. */
  readonly checkpointWordBudget: number
}

/** Tags wrapping the structured summary inside the landed checkpoint node. */
const SUMMARY_OPEN_TAG = '<compacted-summary>'
const SUMMARY_CLOSE_TAG = '</compacted-summary>'

/**
 * The summarization directive, delivered as the FINAL user message after the
 * replayed conversation rather than as a distinct summarizer system prompt.
 * Keeping the conversation's own system prompt, tools, and message prefix in
 * front of it makes the auxiliary call a genuine prefix of the last routed
 * request, so the provider's KV cache is reused instead of invalidated.
 */
const COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  "- [the user's original and evolving goals; quote verbatim where the exact wording matters]",
  '',
  '## Constraints and Prohibitions',
  '- [explicit limits the user set and anything they said NOT to do: forbidden actions, files or areas off-limits, tools or approaches ruled out, scope boundaries, and required ways of working. State each as a standing rule (e.g. "do not X"). A dropped "do not" silently changes the task, so never omit one when merging a prior checkpoint.]',
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus any related user feedback]',
  '',
  '## Rejected Approaches and Dead Ends',
  '- [hypotheses, designs, or fixes that were tried and abandoned, and WHY they failed or were rejected, so the work does not circle back to them. "(none)" only if nothing was ruled out.]',
  '',
  '## Plan and TODO State',
  '- [the current plan or todo list, step by step, each marked done / in progress / pending, in the agreed order. Reproduce the latest agreed plan even if it first appeared earlier in the conversation; this recitation is what the resumed model works from.]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint: the most recent decision that set the current direction AND the concrete actions already taken to carry it out. The decision and its follow-through must travel together, or the resumed model keeps the words and loses the course.]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request and the plan above, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, user preferences, open questions, and data needed to continue that no other section already captures]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections, and preserve every constraint, prohibition, and rejected approach where the exact wording matters.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  `- If the conversation already contains a ${SUMMARY_OPEN_TAG} block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure. Never drop a constraint, prohibition, rejected approach, or plan item when merging — carry each forward unless it is demonstrably satisfied or the user retracted it.`,
].join('\n')

/** What shapes the checkpoint instruction beyond its fixed template. */
interface CheckpointInstructionOptions {
  /** Deployment-configured domain guidance; blank yields the generic checkpoint. */
  readonly guidance: string
  /** Words the checkpoint is asked to stay within; `0` states no budget. */
  readonly wordBudget: number
  /** Replayed messages that remain after the checkpoint; `0` or absent omits the note. */
  readonly retainedMessages?: number
}

/**
 * Share of the word budget any one history section may take. Four sections
 * record how the work got here; at this share they fill three fifths of the
 * budget between them, which leaves the rest for the standing state. It is
 * part of the rule's wording, not a second setting: the standing state is
 * exempt, so the budget itself is what scales how much history survives.
 */
const HISTORY_SECTION_SHARE = 0.15

/**
 * The closing rule that bounds the checkpoint. Without it every compaction
 * carries the prior checkpoint forward and adds to it, so the summary of a
 * long session grows until the output cap cuts it short. The rule names what
 * gives way — the history sections, each with its own figure so the model
 * knows where to cut — and what never does:
 * the standing state a resumed model acts on, and the list of rejected
 * approaches, which is condensed entry by entry but never thinned, or the
 * resumed model walks back into a dead end.
 * @param words - the stated budget; `0` states none.
 * @returns the rule as one more bullet of the instruction's rule list, or an empty string.
 */
function lengthBudgetRule(words: number): string {
  if (words === 0) return ''
  const perSection = Math.max(1, Math.round(words * HISTORY_SECTION_SHARE))
  return `\n- Length budget: about ${words} words for the whole checkpoint, and at most ${perSection} words for any one of Key Technical Concepts, Files and Code, Errors and Fixes, and Critical Context. A prior checkpoint counts against the same budget: rewrite it, do not append to it. In those four sections keep only what the remaining work still depends on — one line per item, each resolved error folded into the lesson learned, and no item that only records how the work got here. Rejected Approaches and Dead Ends keeps every entry, each cut to one line. Never shorten Primary Request and Intent, Constraints and Prohibitions, Plan and TODO State, Pending Jobs, Current Work, or Next Step to make room.`
}

/**
 * The compaction instruction: the fixed structured template, then the length
 * budget as its last rule, then any deployment-specific preservation guidance.
 * A non-empty guidance is appended as its own paragraph so, e.g., a
 * pentest deployment keeps target hosts, services, credentials, confirmed
 * findings, and flags across compaction without the generic coding template
 * having to carry those sections; under a length budget that paragraph says
 * the budget does not justify dropping them. When the request also replays messages that
 * stay in the conversation, a closing note says so: the checkpoint still
 * covers the whole conversation, without transcribing what the resumed model
 * will read verbatim anyway.
 * @param options - the configured budget and guidance, and how many replayed messages stay.
 * @returns the instruction text delivered as the final user message.
 */
export function compactionInstruction(options: CheckpointInstructionOptions): string {
  const trimmed = options.guidance.trim()
  const budgetExemption = options.wordBudget === 0 ? '' : ' or to meet the length budget'
  const domain = trimmed.length === 0
    ? ''
    : `\n\nDomain-specific preservation — in addition to every section above, fold the following facts into whichever sections fit best, keep them verbatim where exactness matters, and never drop them when merging a prior checkpoint${budgetExemption}:\n`
      + trimmed
  const retainedMessages = options.retainedMessages ?? 0
  const retained = retainedMessages === 0
    ? ''
    : `\n\nThe most recent messages above (${retainedMessages} in total) stay in the conversation verbatim, right after this checkpoint. Still fill in every section so the checkpoint is complete on its own, but do not copy long excerpts (code, file contents, command output) from those retained messages.`
  return `${COMPACTION_INSTRUCTION}${lengthBudgetRule(options.wordBudget)}${domain}${retained}`
}

/**
 * The instruction as the final user message of a summarization request.
 * @param options - the configured budget and guidance, and how many replayed messages stay.
 * @returns the user message appended after the replayed conversation.
 */
export function compactionInstructionMessage(options: CheckpointInstructionOptions): Message {
  return createUserMessage({
    content: [{ type: 'text', text: compactionInstruction(options) }],
    source: { kind: 'plugin', plugin: 'neo-compaction-basic' },
  })
}

/** Appended inside the checkpoint when the token cap ended the summary early. */
const TRUNCATION_NOTICE =
  '[This checkpoint was cut short at the summarization token cap: the sections above may be incomplete and later ones are missing entirely. Treat it as a partial record and rely on the messages that follow for anything it does not cover.]'

/** Framing that makes the replacement user message established context. */
const CHECKPOINT_PREAMBLE =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.'

/**
 * The replayed conversation surface the summarizer condenses. Reproducing the
 * last routed request's system prompt, tools, and leading messages verbatim
 * lets the auxiliary call reuse the provider's warm prefix cache; the trailing
 * compaction instruction is then the only novel input.
 */
export interface SummarizationInput {
  /** The conversation's own system prompt, reused for prefix-cache alignment; absent for a system-less request. */
  readonly system?: string
  /** The conversation's tool schemas, reused for prefix-cache alignment; absent when the request carried none. */
  readonly tools?: readonly ToolSchema[]
  /** The shadowed region, in surface order, that precedes the compaction instruction. */
  readonly messages: readonly Message[]
  /**
   * The surface after the shadowed region, in order, which stays in the
   * conversation. Replaying it between the region and the instruction makes
   * the request extend everything the provider last read, so a provider that
   * can only resume its prefix cache from the end of the previous request
   * still serves all of it. A summarizer that sends it reports
   * `retainedSent`. Absent when only the region is replayed.
   */
  readonly retained?: readonly Message[]
}

/** Safe summary content plus the exact auxiliary call envelope recorded with it. */
export type SummaryResult = {
  summary: ContentBlock[]
  provider: string
  model: string
  maxTokens?: number
  /**
   * The token cap ended generation before the model closed the checkpoint, so
   * the captured sections stop mid-structure. The summary is kept anyway —
   * a partial checkpoint still relieves pressure, while discarding it leaves
   * the session growing until the provider rejects it outright.
   */
  truncated?: boolean
  /** Provider-reported usage for this summarization request. */
  usage?: TokenUsage
  /**
   * The request carried `input.retained` after `input.messages`. Only then
   * are the retained nodes logged with the summary, so a summarizer that
   * condenses the region alone leaves this unset.
   */
  retainedSent?: true
} & (
  | {
    /** Complete provider output before the text-only summary projection. */
    rawOutput: ContentBlock[]
    /** Identifies exactly one call through this context's `ctx.llm.stream()`. */
    llmStreamCall: true
  }
  | {
    /** Optional complete output from an unmarked template, remote, or other summarizer. */
    rawOutput?: ContentBlock[]
    /** An unmarked result does not identify a call through this context's LLM seam. */
    llmStreamCall?: never
  }
)

/**
 * Run the default cache-reusing `ctx.llm.stream()` summarization call: replay
 * the conversation prefix, then append the compaction instruction as the final
 * user message so the provider's warm prefix cache is reused.
 * @param ctx - context providing the LLM service.
 * @param config - resolved backend configuration.
 * @param input - replayed conversation prefix (system, tools, and leading messages) to condense.
 * @param agent - supplies routed-model history, fallback model, and session id.
 * @param signal - optional cancellation forwarded to the adapter.
 * @returns safe text-only summary blocks and the exact call envelope and output.
 */
export async function summarizeWithLlm(
  ctx: Context,
  config: SummaryConfig,
  input: SummarizationInput,
  agent: Agent,
  signal?: AbortSignal,
): Promise<SummaryResult> {
  const latest = agent.session.requestHeader()?.config
  const configured = config.summarizationProvider.length === 0
    ? undefined
    : { provider: config.summarizationProvider, model: config.summarizationModel }
  const agentTarget = agent.options.provider !== undefined
    && agent.options.provider.length > 0
    && agent.options.model !== undefined
    && agent.options.model.length > 0
    ? { provider: agent.options.provider, model: agent.options.model }
    : undefined
  const target = configured ?? latest ?? agentTarget
  if (target === undefined) {
    throw new Error(
      'no provider/model available for summarization: set both BasicCompactionConfig summarization fields, route one request, or set both AgentOptions fields',
    )
  }

  const assembler = new BlockAssembler()
  const retained = input.retained ?? []
  const messages: Message[] = [
    ...input.messages,
    ...retained,
    compactionInstructionMessage({
      guidance: config.checkpointGuidance,
      wordBudget: config.checkpointWordBudget,
      retainedMessages: retained.length,
    }),
  ]
  const options: GenerateOptions = {
    provider: target.provider,
    model: target.model,
    messages,
    ...input.system === undefined ? {} : { system: input.system },
    ...input.tools === undefined ? {} : { tools: [...input.tools] },
    maxTokens: config.maxTokens,
    sessionId: agent.session.id,
    purpose: 'compaction',
    ...signal === undefined ? {} : { signal },
  }
  for await (const chunk of ctx.llm.stream(options)) assembler.push(chunk)
  const error = finishError(assembler.finish)
  if (error !== undefined) throw error

  // A cap-truncated checkpoint is incomplete, never worthless: it still
  // condenses the head of the region, and it is the only thing standing
  // between a pressured session and a provider rejection. Keep whatever text
  // landed and mark it; only a run that produced no text at all is a failure.
  const truncated = assembler.finish.kind === 'max-tokens'
  const rawOutput = assembler.blocks()
  const summary = summaryText(rawOutput)
  if (!summary.some(block => block.text.trim().length > 0)) {
    throw truncated ? capExhaustedError() : new Error('summarization produced no text summary content')
  }
  return {
    summary,
    rawOutput,
    llmStreamCall: true,
    provider: options.provider,
    model: options.model,
    maxTokens: config.maxTokens,
    ...(truncated ? { truncated } : {}),
    ...(assembler.usage === undefined ? {} : { usage: assembler.usage }),
    ...(retained.length === 0 ? {} : { retainedSent: true as const }),
  }
}

/**
 * The cap ran out before a single summary character was emitted — the failure
 * mode of a reasoning model whose private thinking consumes the whole budget.
 * @returns the fail-closed error, carrying the actionable remedy.
 */
function capExhaustedError(): Error & { code?: string } {
  const error = new Error(
    'summarization hit the token cap before emitting any summary text '
    + '(a reasoning model can spend the whole budget thinking): raise the compaction maxTokens',
  ) as Error & { code?: string }
  error.code = 'MAX_TOKENS'
  return error
}

/**
 * Wrap raw summary blocks in the durable checkpoint framing.
 * @param summary - safe text-only model output.
 * @param truncated - the cap cut generation short, so the structure ends early.
 * @returns content for the synthesized replacement user message.
 */
export function frameSummary(summary: readonly ContentBlock[], truncated = false): ContentBlock[] {
  return [
    { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}` },
    ...summary,
    ...truncated ? [{ type: 'text' as const, text: TRUNCATION_NOTICE }] : [],
    { type: 'text', text: SUMMARY_CLOSE_TAG },
  ]
}

/** Map a terminal summarization finish to its fail-closed error. */
function finishError(finish: FinishReason): Error | undefined {
  switch (finish.kind) {
    case 'error':
    case 'aborted': {
      const error = new Error(finish.failure.message) as Error & { code?: string }
      error.code = finish.failure.code
      return error
    }
    // 'max-tokens' is deliberately absent: truncation is handled at the call
    // site, which keeps the partial checkpoint when it carries text and only
    // fails when the cap left nothing usable behind.
    default:
      return undefined
  }
}

/** Reject visual output and keep only text before synthesizing a user message. */
function summaryText(
  blocks: readonly ContentBlock[],
): Array<Extract<ContentBlock, { type: 'text' }>> {
  if (contentHasImage(blocks)) {
    throw new LlmError('compaction summary cannot contain image output', 'UNSUPPORTED_CONTENT')
  }
  return blocks.filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text')
}
