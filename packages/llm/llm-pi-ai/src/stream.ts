/**
 * pi-ai assistant event translation into the Harness streaming protocol.
 *
 * pi-ai tool-call arguments are parsed objects while the Harness keeps their
 * raw JSON representation. pi-ai parses argument text that is not complete
 * JSON with a truncating parser, so this module checks the streamed text of
 * each completed call and fails the attempt instead of forwarding truncated
 * arguments. pi-ai also reports failures as terminal stream events, which this
 * module maps into Harness finish chunks.
 *
 * @module @neo/llm-pi-ai/stream
 */

import { CallId, CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, errorChain, INVALID_TOOL_ARGUMENTS_CODE, isContextWindowExceededError, isQuotaExceededError, LlmError, QUOTA_EXCEEDED_CODE } from '@neo/llm'
import type { FinishReason, StreamChunk, TokenUsage } from '@neo/llm'
import { isContextOverflow, parseJsonWithRepair, parseStreamingJson } from '@earendil-works/pi-ai'
import type { AssistantMessage, AssistantMessageEvent, Usage as PiUsage } from '@earendil-works/pi-ai'
import { toPiReplayState } from './replay.ts'

/**
 * Map pi-ai usage to harness counts. `usage.reasoning` (thinking tokens) is a
 * subset pi-ai already folds into `usage.output`; the harness carries it as a
 * separate breakdown (`reasoningTokens`), so `outputTokens` stays the full
 * count and the usage view can still show the reasoning share.
 * @param usage - cumulative usage from the terminal pi-ai event.
 * @returns harness counts; cache and reasoning fields appear only when reported
 *   non-zero (pi-ai reports zeros, not absence; `reasoning` is left undefined by
 *   providers that expose no breakdown).
 */
export function mapUsage(usage: PiUsage): TokenUsage {
  return {
    inputTokens: usage.input,
    outputTokens: usage.output,
    ...usage.cacheRead > 0 ? { cacheReadTokens: usage.cacheRead } : {},
    ...usage.cacheWrite > 0 ? { cacheWriteTokens: usage.cacheWrite } : {},
    ...usage.reasoning !== undefined && usage.reasoning > 0 ? { reasoningTokens: usage.reasoning } : {},
  }
}

/**
 * When the provider bundles thinking tokens into `output` without a breakdown
 * (llama.cpp reports only total completion tokens, even though the model emits
 * `reasoning_content`), estimate the reasoning share by apportioning
 * `outputTokens` by the CHARACTER ratio of thinking vs. visible text — grounded
 * in the real output count, no extra tokenizer call. A provider that already
 * reported `reasoning` (mapped to `reasoningTokens`) is returned unchanged.
 * @param usage - the mapped usage.
 * @param content - the finalized assistant message content blocks.
 * @returns usage with an estimated `reasoningTokens` when the model produced
 *   thinking content and the provider gave no breakdown; otherwise unchanged.
 */
export function withReasoningEstimate(usage: TokenUsage, content: AssistantMessage['content']): TokenUsage {
  if (usage.reasoningTokens !== undefined) return usage
  let thinkingChars = 0
  let textChars = 0
  for (const block of content) {
    if (block.type === 'thinking') thinkingChars += block.thinking.length
    else if (block.type === 'text') textChars += block.text.length
  }
  const total = thinkingChars + textChars
  if (thinkingChars === 0 || total === 0 || usage.outputTokens <= 0) return usage
  return { ...usage, reasoningTokens: Math.round((usage.outputTokens * thinkingChars) / total) }
}

// XXX(pi-ai upstream): pi-ai flattens the caught error to `error.message`
// (api/anthropic-messages.js: `errorMessage = error instanceof Error ?
// error.message : JSON.stringify(error)`), discarding the original Error and its
// `cause` chain before it reaches us. undici carries the actionable transport
// detail on `cause` (e.g. `SocketError: other side closed`) but hands the fetch
// wrapper a bare `terminated`, so we are left pattern-matching terse words here.
// If pi-ai ever forwards the original Error (or a fetch/dispatcher hook that lets
// us capture the cause ourselves), classify on `code`/`cause` instead of text.
//
// pi-ai's SDK-backed providers render an HTTP failure as `<status> <body>`.
// The body can quote another hop's status or wording, such as a gateway 500
// that embeds its upstream's 401 or "invalid request", so when a message leads
// with a status the status rules read only that status and a leading 5xx stays
// SERVER; other wordings scan the whole message.
const LEADING_HTTP_STATUS = /^[45]\d\d\b/

function classifyPiAiError(message: string): string {
  const leadingStatus = LEADING_HTTP_STATUS.exec(message)?.[0]
  const statusSource = leadingStatus ?? message
  if (/\b(?:401|403)\b/.test(statusSource)) return 'AUTH'
  if (isQuotaExceededError(message)) return QUOTA_EXCEEDED_CODE
  if (leadingStatus?.startsWith('5') === true) return 'SERVER'
  if (/\b429\b/.test(statusSource) || /rate.?limit/i.test(message)) return 'RATE_LIMIT'
  // A rejected request body (gateway or provider size cap): resending the same
  // request cannot succeed, so it is invalid, not transient.
  if (/\b413\b/.test(statusSource) || /payload too large|request body too large/i.test(message)) return 'INVALID_REQUEST'
  if (/\b400\b/.test(statusSource) || /invalid.?request/i.test(message)) return 'INVALID_REQUEST'
  if (/\b5\d\d\b/.test(statusSource)) return 'SERVER'
  if (/\btime(?:d)?\s*out\b|timeout/i.test(message)) return 'TIMEOUT'
  // A stream truncated before the provider's terminal event: each pi-ai provider
  // throws its own wording when the wire closes mid-response without a terminal
  // event (`… stream ended before message_stop`, `… before a terminal response
  // event`, `… ended without a terminal event`, `Stream ended without
  // finish_reason`). The connection dropped mid-response, so this is a transport
  // truncation, not a model-level error.
  if (/stream ended (?:before|without)\b/i.test(message)) return 'TRANSPORT'
  if (/\b(?:network|connection|socket|fetch)\b|\bECONN[A-Z]+\b/i.test(message)
    || /\b(?:other side closed|HTTP2 request did not get a response|WebSocket closed unexpectedly)\b/i.test(message)
    // undici renders a mid-stream socket drop as a bare `terminated` (its
    // `cause` — the real SocketError — was flattened away upstream); Node's
    // stream layer says `Premature close`.
    || /\bterminated\b|premature close/i.test(message)) {
    return 'TRANSPORT'
  }
  return 'PI_AI_ERROR'
}

/**
 * Map a terminal pi-ai event to the harness finish reason.
 * @param message - the assistant message carried by the `done` or `error` event.
 * @param contextWindow - resolved catalog capacity for usage-based overflow detection.
 * @returns the mapped harness reason. Recognized error text, `stop` usage above
 *   `contextWindow`, and zero-output `length` usage that fills the window map
 *   to `CONTEXT_WINDOW_EXCEEDED`; a `stop` with no content blocks maps to an
 *   `EMPTY_RESPONSE` error.
 */
export function mapStopReason(message: AssistantMessage, contextWindow?: number): FinishReason {
  const piAiOverflow = isContextOverflow(message, contextWindow)
  const harnessOverflow = message.stopReason === 'error'
    && message.errorMessage !== undefined
    && isContextWindowExceededError(message.errorMessage)
  if (piAiOverflow || harnessOverflow) {
    return {
      kind: 'error',
      failure: {
        message: message.errorMessage ?? `pi-ai detected context overflow for model "${message.model}"`,
        code: CONTEXT_WINDOW_EXCEEDED_CODE,
      },
    }
  }

  switch (message.stopReason) {
    case 'stop':
      // A terminal stop that produced no content blocks is a degenerate
      // provider completion, not a successful (empty) assistant message.
      if (message.content.length === 0) {
        return {
          kind: 'error',
          failure: {
            message: `model "${message.model}" returned a completed response with no content`,
            code: EMPTY_RESPONSE_CODE,
          },
        }
      }
      return { kind: 'stop' }
    case 'length': return { kind: 'max-tokens' }
    case 'toolUse': return { kind: 'tool-calls' }
    case 'aborted': return {
      kind: 'aborted',
      failure: { message: message.errorMessage ?? 'pi-ai stream aborted', code: 'ABORTED' },
    }
    case 'error': {
      const text = message.errorMessage ?? 'pi-ai stream error'
      return { kind: 'error', failure: { message: text, code: classifyPiAiError(text) } }
    }
  }
}


/**
 * The blocks the harness will persist for a finished response. The
 * BlockAssembler drops tool calls a max-tokens cut left unexecutable; the
 * replay state must describe that same filtered content, otherwise every
 * later request fails to recombine the durable message with its metadata.
 */
function replayableMessage(message: AssistantMessage, reason: FinishReason): AssistantMessage {
  if (reason.kind !== 'max-tokens') return message
  return { ...message, content: message.content.filter(block => block.type !== 'toolCall') }
}

/**
 * Name the defect that keeps streamed argument text from being one complete
 * JSON object. The parse is the non-truncating one pi-ai tries first: strict
 * JSON, then its repair of string literals.
 * @param streamed - non-blank concatenated `toolcall_delta` text of one call.
 * @returns the defect, or undefined when the text is one complete JSON object.
 */
function completeArgumentsDefect(streamed: string): string | undefined {
  try {
    const complete: unknown = parseJsonWithRepair(streamed)
    return typeof complete === 'object' && complete !== null && !Array.isArray(complete)
      ? undefined
      : 'are not a JSON object'
  } catch (error: unknown) {
    return `are not valid JSON: ${errorChain(error)}`
  }
}

/**
 * Decide whether the arguments pi-ai attached to a completed tool call came
 * from its truncating parse of invalid streamed text.
 *
 * Blank streamed text keeps pi-ai's arguments: it is a call without arguments,
 * or a provider that delivers arguments without deltas. pi-ai's Responses path
 * can replace the streamed text with final arguments it does not expose:
 * arguments that differ from the truncating parse of the streamed text came
 * from there and are kept, while arguments equal to it cannot be told apart
 * from a truncation and fail.
 * @param streamed - concatenated `toolcall_delta` text of the call.
 * @param parsed - the arguments pi-ai attached to the completed call.
 * @returns the defect of the streamed text, or undefined when `parsed` is usable.
 */
function streamedArgumentsDefect(streamed: string, parsed: unknown): string | undefined {
  if (streamed.trim() === '') return undefined
  const defect = completeArgumentsDefect(streamed)
  if (defect === undefined) return undefined
  return JSON.stringify(parseStreamingJson(streamed)) === JSON.stringify(parsed) ? defect : undefined
}

/**
 * Translate the pi-ai event stream into StreamChunks. pi-ai never throws
 * mid-stream — failures arrive as `error` events, which become error/aborted
 * `finish` chunks (the harness protocol's other error-delivery style).
 * @param events - one assistant turn's pi-ai event stream.
 * @param contextWindow - resolved catalog capacity for usage-based overflow detection.
 * @returns the harness chunks, ending with `usage` then `finish`; throws
 *   `LlmError` (`STREAM_CLOSED`) if the source ends without a terminal event.
 *   A completed response with a tool call whose streamed argument text is not
 *   one complete JSON object ends with an `INVALID_TOOL_ARGUMENTS` error finish
 *   that carries no replay state; a max-tokens cut and a response that already
 *   maps to a failure keep their own finish.
 */
export async function* toStreamChunks(
  events: AsyncIterable<AssistantMessageEvent>,
  contextWindow?: number,
): AsyncGenerator<StreamChunk> {
  // pi-ai contentIndex ↔ our block index map 1:1 (both count blocks from 0
  // in stream order), but we track ids per index for tool calls.
  const toolIds = new Map<number, { id: string; name: string }>()
  // Concatenated `toolcall_delta` text per tool-call block index.
  const streamedArguments = new Map<number, string>()
  // The first call with invalid arguments names the failure of the response.
  let invalidArguments: string | undefined

  for await (const event of events) {
    switch (event.type) {
      case 'start':
        break
      case 'text_start':
        yield { type: 'block-start', index: event.contentIndex, blockType: 'text' }
        break
      case 'text_delta':
        yield { type: 'text-delta', index: event.contentIndex, text: event.delta }
        break
      case 'text_end':
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'text', text: event.content } }
        break
      case 'thinking_start':
        yield { type: 'block-start', index: event.contentIndex, blockType: 'reasoning' }
        break
      case 'thinking_delta':
        yield { type: 'reasoning-delta', index: event.contentIndex, text: event.delta }
        break
      case 'thinking_end':
        yield { type: 'block-end', index: event.contentIndex, block: { type: 'reasoning', text: event.content } }
        break
      case 'toolcall_start': {
        // The id/name live on the partial's content at this index.
        const partial = event.partial.content[event.contentIndex]
        const id = partial?.type === 'toolCall' ? partial.id : ''
        const name = partial?.type === 'toolCall' ? partial.name : ''
        toolIds.set(event.contentIndex, { id, name })
        yield { type: 'block-start', index: event.contentIndex, blockType: 'tool-call' }
        break
      }
      case 'toolcall_delta': {
        const known = toolIds.get(event.contentIndex)
        streamedArguments.set(event.contentIndex, (streamedArguments.get(event.contentIndex) ?? '') + event.delta)
        yield {
          type: 'tool-call-delta',
          index: event.contentIndex,
          id: CallId(known?.id ?? ''),
          ...known?.name !== undefined && known.name.length > 0 ? { name: known.name } : {},
          argumentsDelta: event.delta,
        }
        break
      }
      case 'toolcall_end': {
        const streamed = streamedArguments.get(event.contentIndex) ?? ''
        const defect = streamedArgumentsDefect(streamed, event.toolCall.arguments)
        if (defect !== undefined) invalidArguments ??= `tool call "${event.toolCall.name}" arguments ${defect}`
        yield {
          type: 'block-end',
          index: event.contentIndex,
          block: {
            type: 'tool-call',
            id: CallId(event.toolCall.id),
            name: event.toolCall.name,
            // pi-ai hands back the PARSED arguments; the harness vocabulary
            // keeps the raw string. Invalid text stays as the model produced
            // it, never as pi-ai's truncated object.
            arguments: defect === undefined ? JSON.stringify(event.toolCall.arguments) : streamed,
          },
        }
        break
      }
      case 'done': {
        const reason = mapStopReason(event.message, contextWindow)
        yield { type: 'usage', usage: withReasoningEstimate(mapUsage(event.message.usage), event.message.content) }
        // A max-tokens cut keeps its reason so the assembler drops the incomplete
        // call, and a response that already maps to a failure keeps that failure.
        if (invalidArguments !== undefined && (reason.kind === 'stop' || reason.kind === 'tool-calls')) {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { message: invalidArguments, code: INVALID_TOOL_ARGUMENTS_CODE } },
          }
          return
        }
        yield {
          type: 'finish',
          reason,
          replayState: toPiReplayState(replayableMessage(event.message, reason)),
        }
        return
      }
      case 'error':
        // In-stream error delivery (pi-ai's style) → error finish chunk
        // (the harness's other sanctioned error path besides throwing).
        yield { type: 'usage', usage: mapUsage(event.error.usage) }
        yield { type: 'finish', reason: mapStopReason(event.error, contextWindow) }
        return
      // no default: AssistantMessageEvent is pi-ai's closed union; a new
      // event type should fail compilation here via tsc's exhaustiveness
      // when one is added (switch covers all current variants).
    }
  }
  throw new LlmError('pi-ai event stream ended without done/error', 'STREAM_CLOSED')
}
