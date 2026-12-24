import { describe, expect, it, vi } from 'vitest'
import { AttachmentId } from '@neo/attachment'
import type { AttachmentStore } from '@neo/attachment'
import { createUserMessage, CallId, CONTEXT_WINDOW_EXCEEDED_CODE, EMPTY_RESPONSE_CODE, INVALID_TOOL_ARGUMENTS_CODE, LlmError, createMessage } from '@neo/llm'
import type { ContentBlock, StreamChunk } from '@neo/llm'
import { parseStreamingJson } from '@earendil-works/pi-ai'
import type { AssistantMessage, AssistantMessageEvent, Usage } from '@earendil-works/pi-ai'
import { toPiContext } from '../src/context.ts'
import { toPiReplayState } from '../src/replay.ts'
import { mapStopReason, mapUsage, toStreamChunks, withReasoningEstimate } from '../src/stream.ts'

function usage(input = 0, output = 0, cacheRead = 0, cacheWrite = 0, reasoning?: number): Usage {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...reasoning === undefined ? {} : { reasoning },
    totalTokens: input + output + cacheRead + cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  }
}

function assistant(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: 'openai-completions',
    provider: 'zai',
    model: 'glm-5.2',
    usage: usage(),
    stopReason: 'stop',
    timestamp: 0,
    ...overrides,
  }
}

async function* feed(...events: AssistantMessageEvent[]): AsyncGenerator<AssistantMessageEvent> {
  for (const event of events) yield event
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

describe('toPiContext', () => {
  it('maps system prompt, user text, and tools', () => {
    const context = toPiContext({
      provider: 'zai',
      model: 'glm-5.2',
      system: 'be helpful',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'hi' }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
      tools: [{ name: 'f', description: 'F', parameters: { type: 'object', properties: {} } }],
    })
    expect(context.systemPrompt).toBe('be helpful')
    expect(context.messages).toEqual([{ role: 'user', content: 'hi', timestamp: 0 }])
    expect(context.tools).toEqual([
      { name: 'f', description: 'F', parameters: { type: 'object', properties: {} } },
    ])
  })

  it('omits empty tools and absent system prompt', () => {
    const context = toPiContext({ provider: 'zai', model: 'm', messages: [], tools: [] })
    expect(context.systemPrompt).toBeUndefined()
    expect(context.tools).toBeUndefined()
  })

  it('resolves durable image references into native pi-ai image content', async () => {
    const attachment = {
      attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
      mediaType: 'image/png' as const,
      bytes: 3,
      width: 1,
      height: 1,
    }
    const readImage = vi.fn().mockResolvedValue({ ref: attachment, data: Uint8Array.of(1, 2, 3) })
    const context = await toPiContext({
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{ type: 'text', text: 'describe' }, { type: 'image', attachment }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    }, { readImage } as unknown as AttachmentStore)

    expect(readImage).toHaveBeenCalledWith(attachment)
    expect(context.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'describe' },
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
      ],
      timestamp: 0,
    })
  })

  it('flattens nested tool-result images into the enclosing result', async () => {
    const attachment = {
      attachmentId: AttachmentId(`sha256:${'c'.repeat(64)}`),
      mediaType: 'image/png' as const,
      bytes: 3,
      width: 1,
      height: 1,
    }
    const readImage = vi.fn().mockResolvedValue({ ref: attachment, data: Uint8Array.of(1, 2, 3) })
    const context = await toPiContext({
      provider: 'openai',
      model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{
          type: 'tool-result',
          toolCallId: CallId('outer'),
          content: [
            { type: 'tool-result', toolCallId: CallId('empty'), content: [] },
            { type: 'text', text: 'before' },
            { type: 'tool-result', toolCallId: CallId('text'), content: [{ type: 'text', text: 'middle' }] },
            {
              type: 'tool-result',
              toolCallId: CallId('inner'),
              content: [
                { type: 'image', attachment },
                { type: 'text', text: 'after' },
              ],
            },
          ],
        }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    }, { readImage } as unknown as AttachmentStore)

    expect(context.messages).toEqual([{
      role: 'toolResult',
      toolCallId: 'outer',
      toolName: 'unknown',
      content: [
        { type: 'text', text: 'before' },
        { type: 'text', text: 'middle' },
        { type: 'image', data: 'AQID', mimeType: 'image/png' },
        { type: 'text', text: 'after' },
      ],
      isError: false,
      timestamp: 0,
    }])
  })

  it('rejects structured image history when no durable resolver is supplied', () => {
    expect(() => toPiContext({
      provider: 'openai', model: 'gpt-4.1',
      messages: [createUserMessage({
        content: [{
          type: 'image',
          attachment: {
            attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`),
            mediaType: 'image/png', bytes: 1, width: 1, height: 1,
          },
        }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_CONTENT' }))
  })

  it('maps assistant text/reasoning/tool-call blocks', () => {
    const context = toPiContext({
      provider: 'zai',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'hmm' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: CallId('c1'), name: 'f', arguments: '{"a":1}' },
        ],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })
    const message = context.messages[0] as AssistantMessage
    expect(message.role).toBe('assistant')
    expect(message.stopReason).toBe('toolUse')
    expect(message.content).toEqual([
      { type: 'thinking', thinking: 'hmm' },
      { type: 'text', text: 'calling' },
      { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 } },
    ])
  })

  it('marks tool-call-free assistant messages with stopReason stop', () => {
    const context = toPiContext({
      provider: 'zai',
      model: 'm',
      messages: [createMessage({
        role: 'assistant', content: [{ type: 'text', text: 'done' }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })
    expect((context.messages[0] as AssistantMessage).stopReason).toBe('stop')
  })

  it('preserves provider and model for foreign assistant messages without replay state', () => {
    const context = toPiContext({
      provider: 'openai',
      model: 'new-model',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: { kind: 'model', provider: 'zai', model: 'old-model' },
      })],
    })
    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'neo-foreign',
      provider: 'zai',
      model: 'old-model',
    })
  })

  it('parses malformed tool-call arguments to {}', () => {
    const context = toPiContext({
      provider: 'zai',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: CallId('c1'), name: 'f', arguments: '{broken' }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })
    const message = context.messages[0] as AssistantMessage
    expect(message.content[0]).toEqual({ type: 'toolCall', id: 'c1', name: 'f', arguments: {} })
  })

  it('parses non-object argument JSON (arrays, scalars) to {}', () => {
    const context = toPiContext({
      provider: 'zai',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'tool-call', id: CallId('c1'), name: 'f', arguments: '[1,2]' }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })
    expect((context.messages[0] as AssistantMessage).content[0]).toMatchObject({ arguments: {} })
  })

  it('recovers toolName for tool results from the preceding assistant call', () => {
    const context = toPiContext({
      provider: 'zai',
      model: 'm',
      messages: [
        createMessage({
          role: 'assistant',
          content: [{ type: 'tool-call', id: CallId('c1'), name: 'get_weather', arguments: '{}' }],
          source: { kind: 'plugin', plugin: 'test' },
        }),
        createUserMessage({
          content: [{
            type: 'tool-result',
            toolCallId: CallId('c1'),
            content: [
              { type: 'text', text: 'Sunny' },
              { type: 'tool-result', toolCallId: CallId('nested'), content: [{ type: 'text', text: '!' }] },
              { type: 'chart', data: 'ignored' } as unknown as ContentBlock,
            ],
          }],
          source: { kind: 'plugin', plugin: 'test' },
        }),
      ],
    })
    expect(context.messages[1]).toEqual({
      role: 'toolResult',
      toolCallId: 'c1',
      toolName: 'get_weather',
      content: [{ type: 'text', text: 'Sunny!' }],
      isError: false,
      timestamp: 0,
    })
  })

  it('labels unmatched tool results with toolName unknown and keeps isError', () => {
    const context = toPiContext({
      provider: 'zai',
      model: 'm',
      messages: [createUserMessage({
        content: [{ type: 'tool-result', toolCallId: CallId('zz'), content: [], isError: true }],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })
    expect(context.messages[0]).toMatchObject({
      role: 'toolResult',
      toolName: 'unknown',
      isError: true,
      content: [{ type: 'text', text: '(no output)' }],
    })
  })

  it('splits mixed user text + tool results and folds history system messages', () => {
    const context = toPiContext({
      provider: 'zai',
      model: 'm',
      messages: [
        createMessage({
          role: 'system', content: [{ type: 'text', text: 'rule' }],
          source: { kind: 'plugin', plugin: 'test' },
        }),
        createUserMessage({
          content: [
            { type: 'text', text: 'note' },
            { type: 'tool-result', toolCallId: CallId('c1'), content: [{ type: 'text', text: 'ok' }] },
          ],
          source: { kind: 'plugin', plugin: 'test' },
        }),
      ],
    })
    expect(context.messages.map(message => message.role)).toEqual(['user', 'user', 'toolResult'])
  })

  it('skips plugin-added (unknown) blocks in assistant content', () => {
    const context = toPiContext({
      provider: 'zai',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'chart', data: 'x' } as unknown as ContentBlock,
          { type: 'text', text: 'visible' },
        ],
        source: { kind: 'plugin', plugin: 'test' },
      })],
    })
    expect((context.messages[0] as AssistantMessage).content).toEqual([{ type: 'text', text: 'visible' }])
  })

  it('recombines durable content with pi-ai replay metadata across target providers and models', () => {
    const state = toPiReplayState(assistant({
      api: 'openai-responses',
      provider: 'openai',
      model: 'gpt-5',
      responseModel: 'gpt-5-2026-01-01',
      responseId: 'resp_123',
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: 'private reasoning', thinkingSignature: 'think-sig', redacted: true },
        { type: 'text', text: 'calling', textSignature: 'text-sig' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 }, thoughtSignature: 'tool-sig' },
      ],
    }))
    const context = toPiContext({
      provider: 'anthropic',
      model: 'claude-next',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'private reasoning' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: CallId('c1'), name: 'f', arguments: '{"a":1}' },
        ],
        source: {
          kind: 'model',
          ...{ provider: 'openai', model: 'gpt-5', replayState: state },
        },
      })],
    })

    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      api: 'openai-responses',
      provider: 'openai',
      model: 'gpt-5',
      responseModel: 'gpt-5-2026-01-01',
      responseId: 'resp_123',
      stopReason: 'toolUse',
      content: [
        { type: 'thinking', thinking: 'private reasoning', thinkingSignature: 'think-sig', redacted: true },
        { type: 'text', text: 'calling', textSignature: 'text-sig' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 }, thoughtSignature: 'tool-sig' },
      ],
    })
  })

  it('replays all native block kinds when optional metadata is absent', () => {
    const state = toPiReplayState(assistant({
      content: [
        { type: 'thinking', thinking: 'private reasoning' },
        { type: 'text', text: 'calling' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 } },
      ],
    }))
    const context = toPiContext({
      provider: 'zai',
      model: 'new-model',
      messages: [createMessage({
        role: 'assistant',
        content: [
          { type: 'reasoning', text: 'private reasoning' },
          { type: 'text', text: 'calling' },
          { type: 'tool-call', id: CallId('c1'), name: 'f', arguments: '{"a":1}' },
        ],
        source: {
          kind: 'model',
          ...{ provider: 'zai', model: 'glm-5.2', replayState: state },
        },
      })],
    })

    expect(context.messages[0]).toMatchObject({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'private reasoning' },
        { type: 'text', text: 'calling' },
        { type: 'toolCall', id: 'c1', name: 'f', arguments: { a: 1 } },
      ],
    })
    expect(context.messages[0]).not.toHaveProperty('responseModel')
    expect(context.messages[0]).not.toHaveProperty('responseId')
  })

  it('rejects unsupported replay-state versions with a stable error code', () => {
    try {
      toPiContext({
        provider: 'zai',
        model: 'm',
        messages: [createMessage({
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
          source: {
            kind: 'model',
            ...{
              provider: 'zai',
              model: 'old',
              replayState: { kind: 'pi-ai', version: 2 },
            },
          },
        })],
      })
      expect.fail('expected invalid replay state')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(LlmError)
      expect((error as LlmError).code).toBe('INVALID_REPLAY_STATE')
      expect((error as Error).message).toContain('unsupported version 2')
    }
  })

  it('falls back to a foreign assistant when replay blocks do not match the durable content', () => {
    // Durable content is the source of truth: a desynced replay state costs
    // signature fidelity, never the session.
    const state = toPiReplayState(assistant({ content: [{ type: 'text', text: 'done' }] }))
    expect(toPiContext({
      provider: 'zai',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'reasoning', text: 'done' }],
        source: {
          kind: 'model',
          ...{ provider: 'zai', model: 'glm-5.2', replayState: state },
        },
      })],
    }).messages[0]).toMatchObject({
      role: 'assistant',
      api: 'neo-foreign',
      content: [{ type: 'thinking', thinking: 'done' }],
    })
  })

  it('falls back to a foreign assistant when the replay block count differs from durable content', () => {
    const state = toPiReplayState(assistant())
    expect(toPiContext({
      provider: 'zai',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          ...{ provider: 'zai', model: 'glm-5.2', replayState: state },
        },
      })],
    }).messages[0]).toMatchObject({
      role: 'assistant',
      api: 'neo-foreign',
      provider: 'zai',
      model: 'glm-5.2',
      content: [{ type: 'text', text: 'done' }],
    })
  })

  const validReplay = {
    kind: 'pi-ai',
    version: 1,
    api: 'openai-completions',
    provider: 'zai',
    model: 'glm-5.2',
    stopReason: 'stop',
    blocks: [{ type: 'text' }],
  }

  it.each([
    ['provider', { ...validReplay, provider: 'openai' }],
    ['model', { ...validReplay, model: 'glm-5.1' }],
  ])('falls back to a foreign assistant when the replay %s differs from assistant source', (_field, replayState) => {
    expect(toPiContext({
      provider: 'zai',
      model: 'next-model',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          ...{ provider: 'zai', model: 'glm-5.2', replayState },
        },
      })],
    }).messages[0]).toMatchObject({
      role: 'assistant',
      api: 'neo-foreign',
      provider: 'zai',
      model: 'glm-5.2',
      content: [{ type: 'text', text: 'done' }],
    })
  })

  it.each([
    ['number state', 1, 'expected an object'],
    ['null state', null, 'expected an object'],
    ['array state', [], 'expected an object'],
    ['unknown kind', { ...validReplay, kind: 'other' }, 'unknown state kind'],
    ['non-string api', { ...validReplay, api: 1 }, 'api must be a non-empty string'],
    ['empty provider', { ...validReplay, provider: '' }, 'provider must be a non-empty string'],
    ['missing model', { ...validReplay, model: undefined }, 'model must be a non-empty string'],
    ['unknown stop reason', { ...validReplay, stopReason: 'pause' }, 'unknown stopReason'],
    ['non-string response model', { ...validReplay, responseModel: 1 }, 'responseModel must be a string'],
    ['non-string response id', { ...validReplay, responseId: 1 }, 'responseId must be a string'],
    ['non-array blocks', { ...validReplay, blocks: 'text' }, 'blocks must be an array'],
    ['number block', { ...validReplay, blocks: [1] }, 'block 0 must be an object'],
    ['null block', { ...validReplay, blocks: [null] }, 'block 0 must be an object'],
    ['array block', { ...validReplay, blocks: [[]] }, 'block 0 must be an object'],
    ['unknown block type', { ...validReplay, blocks: [{ type: 'audio' }] }, 'block 0 has an unknown type'],
    ['non-string signature', { ...validReplay, blocks: [{ type: 'text', textSignature: 1 }] }, 'textSignature must be a string'],
    ['non-boolean redaction', { ...validReplay, blocks: [{ type: 'reasoning', redacted: 'yes' }] }, 'redacted must be boolean'],
  ])('rejects malformed replay state: %s', (_name, replayState, message) => {
    expect(() => toPiContext({
      provider: 'zai',
      model: 'm',
      messages: [createMessage({
        role: 'assistant',
        content: [{ type: 'text', text: 'done' }],
        source: {
          kind: 'model',
          ...{ provider: 'zai', model: 'glm-5.2', replayState },
        },
      })],
    })).toThrow(message)
  })
})

describe('toStreamChunks', () => {
  const partialWithToolCall = assistant({
    content: [{ type: 'toolCall', id: 'call-1', name: 'f', arguments: {} }],
  })

  it('maps text events to text blocks', async () => {
    const done = assistant({ content: [{ type: 'text', text: 'hi' }], usage: usage(3, 2) })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'start', partial: assistant() },
      { type: 'text_start', contentIndex: 0, partial: assistant() },
      { type: 'text_delta', contentIndex: 0, delta: 'hi', partial: assistant() },
      { type: 'text_end', contentIndex: 0, content: 'hi', partial: assistant() },
      { type: 'done', reason: 'stop', message: done },
    )))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'hi' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'hi' } },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } },
      {
        type: 'finish',
        reason: { kind: 'stop' },
        replayState: {
          kind: 'pi-ai',
          version: 1,
          api: 'openai-completions',
          provider: 'zai',
          model: 'glm-5.2',
          stopReason: 'stop',
          blocks: [{ type: 'text' }],
        },
      },
    ])
  })

  it('maps thinking events to reasoning blocks', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'thinking_start', contentIndex: 0, partial: assistant() },
      { type: 'thinking_delta', contentIndex: 0, delta: 'mull', partial: assistant() },
      { type: 'thinking_end', contentIndex: 0, content: 'mull', partial: assistant() },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks.slice(0, 3)).toEqual([
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'mull' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'mull' } },
    ])
  })

  it('maps tool-call events, re-stringifying parsed arguments', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_start', contentIndex: 0, partial: partialWithToolCall },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{"a"', partial: partialWithToolCall },
      { type: 'toolcall_delta', contentIndex: 0, delta: ':1}', partial: partialWithToolCall },
      {
        type: 'toolcall_end',
        contentIndex: 0,
        toolCall: { type: 'toolCall', id: 'call-1', name: 'f', arguments: { a: 1 } },
        partial: partialWithToolCall,
      },
      { type: 'done', reason: 'toolUse', message: assistant({ content: partialWithToolCall.content, stopReason: 'toolUse' }) },
    )))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'f', argumentsDelta: '{"a"' },
      { type: 'tool-call-delta', index: 0, id: 'call-1', name: 'f', argumentsDelta: ':1}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-1', name: 'f', arguments: '{"a":1}' } },
      { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
      {
        type: 'finish',
        reason: { kind: 'tool-calls' },
        replayState: {
          kind: 'pi-ai',
          version: 1,
          api: 'openai-completions',
          provider: 'zai',
          model: 'glm-5.2',
          stopReason: 'toolUse',
          blocks: [{ type: 'tool-call' }],
        },
      },
    ])
  })

  it('drops tool calls from the replay state when max-tokens truncates the response', async () => {
    // The BlockAssembler discards tool calls on max-tokens; the replay state
    // must describe the same blocks or every later replay fails to recombine.
    const truncated = assistant({
      content: [{ type: 'text', text: 'partial' }, ...partialWithToolCall.content],
      stopReason: 'length',
    })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'text_start', contentIndex: 0, partial: assistant() },
      { type: 'text_end', contentIndex: 0, content: 'partial', partial: assistant() },
      { type: 'toolcall_start', contentIndex: 1, partial: partialWithToolCall },
      { type: 'done', reason: 'length', message: truncated },
    )))
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'max-tokens' },
      replayState: { stopReason: 'length', blocks: [{ type: 'text' }] },
    })
  })

  it('tolerates toolcall_start with a missing partial entry', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_start', contentIndex: 0, partial: assistant() },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{}', partial: assistant() },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks[1]).toEqual({ type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '{}' })
  })

  it('maps error events to error finish chunks (in-stream error style)', async () => {
    const error = assistant({ stopReason: 'error', errorMessage: 'boom', usage: usage(1, 0) })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'error', reason: 'error', error },
    )))
    expect(chunks).toEqual([
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } },
      { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'PI_AI_ERROR' } } },
    ])
  })

  it('maps aborted error events to aborted finish', async () => {
    const error = assistant({ stopReason: 'aborted' })
    const chunks = await collect(toStreamChunks(feed({ type: 'error', reason: 'aborted', error })))
    expect(chunks.at(-1)).toEqual({
      type: 'finish',
      reason: { kind: 'aborted', failure: { message: 'pi-ai stream aborted', code: 'ABORTED' } },
    })
  })

  it('rejects a stream that ends without done or error', async () => {
    await expect(collect(toStreamChunks(feed({ type: 'start', partial: assistant() }))))
      .rejects.toThrow(/without done\/error/)
  })

  it('preserves an unknown SDK iterator Error exactly', async () => {
    const original = Object.assign(new Error('SDK transport exploded'), { code: 'ECONNRESET' })
    async function* failedSdkStream(): AsyncGenerator<AssistantMessageEvent> {
      throw original
    }

    await expect(collect(toStreamChunks(failedSdkStream()))).rejects.toBe(original)
  })
})

describe('mapStopReason / mapUsage', () => {
  it.each([
    ['stop', { kind: 'stop' }],
    ['length', { kind: 'max-tokens' }],
    ['toolUse', { kind: 'tool-calls' }],
    ['aborted', { kind: 'aborted', failure: { message: 'pi-ai stream aborted', code: 'ABORTED' } }],
  ] as const)('maps %s', (stopReason, expected) => {
    expect(mapStopReason(assistant({ stopReason, content: [{ type: 'text', text: 'ok' }] }))).toEqual(expected)
  })

  it('classifies a completed stop with no content as an EMPTY_RESPONSE error', () => {
    expect(mapStopReason(assistant({ stopReason: 'stop' }))).toEqual({
      kind: 'error',
      failure: {
        message: 'model "glm-5.2" returned a completed response with no content',
        code: EMPTY_RESPONSE_CODE,
      },
    })
  })

  it('keeps a thinking-only stop successful (any block counts as content)', () => {
    expect(mapStopReason(assistant({ stopReason: 'stop', content: [{ type: 'thinking', thinking: 'mull' }] })))
      .toEqual({ kind: 'stop' })
  })

  it('defaults the error message when pi-ai omits it', () => {
    expect(mapStopReason(assistant({ stopReason: 'error' })))
      .toEqual({ kind: 'error', failure: { message: 'pi-ai stream error', code: 'PI_AI_ERROR' } })
  })

  it('maps routable HTTP-ish error messages to stable codes', () => {
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 401: bad key' })))
      .toMatchObject({ kind: 'error', failure: { code: 'AUTH' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 429: rate limit' })))
      .toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 429: insufficient_quota' })))
      .toMatchObject({ kind: 'error', failure: { code: 'QUOTA' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'OpenAI API error (429): You exceeded your current quota, please check your plan and billing details.',
    }))).toMatchObject({ kind: 'error', failure: { code: 'QUOTA' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'HTTP 500: backend down' })))
      .toMatchObject({ kind: 'error', failure: { code: 'SERVER' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'provider timed out' })))
      .toMatchObject({ kind: 'error', failure: { code: 'TIMEOUT' } })
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage: 'ECONNRESET socket closed' })))
      .toMatchObject({ kind: 'error', failure: { code: 'TRANSPORT' } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'HTTP 400: input exceeds the model context window limit',
    }))).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'HTTP 400: request too large for model context',
    }))).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'HTTP 400: invalid input: temperature exceeds maximum allowed value',
    }))).toMatchObject({ kind: 'error', failure: { code: 'INVALID_REQUEST' } })
  })

  it.each([
    // A gateway 500 that relays its upstream's 401 in the body, as the OpenAI SDK renders it.
    ['500 {"error":{"message":"upstream returned an error response","upstream":{"status":401}}}', 'SERVER'],
    ['502 {"error":{"message":"upstream status 400"}}', 'SERVER'],
    ['404 {"error":{"message":"upstream status 403"}}', 'PI_AI_ERROR'],
    ['401 {"error":{"type":"authentication_error","message":"invalid api key"}}', 'AUTH'],
    ['429 Too Many Requests: slow down', 'RATE_LIMIT'],
    // A leading 5xx keeps its own class over wording quoted from another hop.
    ['500 upstream rate limit reached', 'SERVER'],
    ['502 {"error":"upstream: invalid request"}', 'SERVER'],
    ['503 upstream said: payload too large', 'SERVER'],
    ['500 {"error":{"code":"insufficient_quota"}}', 'QUOTA'],
    ['413 Payload Too Large', 'INVALID_REQUEST'],
    ['proxy rejected the request: request body too large', 'INVALID_REQUEST'],
    ['422 invalid request: unknown field', 'INVALID_REQUEST'],
  ] as const)('classifies %s by its leading response status', (errorMessage, code) => {
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage })))
      .toMatchObject({ kind: 'error', failure: { code } })
  })

  it.each([
    'other side closed',
    'HTTP2 request did not get a response',
    'WebSocket closed unexpectedly',
    // undici flattens a mid-stream socket drop to this bare word (its SocketError
    // cause is discarded upstream before it reaches us).
    'terminated',
    'Premature close',
    // pi-ai's per-provider throws when the wire closes before the terminal event.
    'Anthropic stream ended before message_stop',
    'OpenAI Responses stream ended before a terminal response event',
    'openrouter stream ended without a terminal event',
    'Stream ended without finish_reason',
  ])('maps pi-ai transport wording %j', (errorMessage) => {
    expect(mapStopReason(assistant({ stopReason: 'error', errorMessage })))
      .toMatchObject({ kind: 'error', failure: { code: 'TRANSPORT' } })
  })

  it('uses pi-ai provider-specific overflow classification without losing rate-limit exclusions', () => {
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'prompt is too long: 213462 tokens > 200000 maximum',
    }))).toMatchObject({ kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } })
    expect(mapStopReason(assistant({
      stopReason: 'error',
      errorMessage: 'ThrottlingException: Too many tokens, rate limit reached',
    }))).toMatchObject({ kind: 'error', failure: { code: 'RATE_LIMIT' } })
  })

  it('uses the resolved context window for silent and length-stop overflows', () => {
    // Non-empty content keeps the no-window branch on the successful stop path
    // (an empty stop is EMPTY_RESPONSE, covered above); overflow wins over both.
    const silent = assistant({ stopReason: 'stop', usage: usage(101, 0), content: [{ type: 'text', text: 'x' }] })
    expect(mapStopReason(silent)).toEqual({ kind: 'stop' })
    expect(mapStopReason(silent, 100)).toEqual({
      kind: 'error',
      failure: {
        message: 'pi-ai detected context overflow for model "glm-5.2"',
        code: CONTEXT_WINDOW_EXCEEDED_CODE,
      },
    })

    const truncated = assistant({ stopReason: 'length', usage: usage(80, 0, 19) })
    expect(mapStopReason(truncated)).toEqual({ kind: 'max-tokens' })
    expect(mapStopReason(truncated, 100)).toMatchObject({
      kind: 'error',
      failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE },
    })
  })

  it('maps cache fields only when nonzero', () => {
    expect(mapUsage(usage(10, 5, 8, 2))).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 8,
      cacheWriteTokens: 2,
    })
    expect(mapUsage(usage(10, 5))).toEqual({ inputTokens: 10, outputTokens: 5 })
  })

  it('forwards reasoning tokens as a breakdown when the provider reports them nonzero', () => {
    expect(mapUsage(usage(10, 5, 0, 0, 3))).toEqual({ inputTokens: 10, outputTokens: 5, reasoningTokens: 3 })
    // Zero or absent reasoning is omitted (providers with no breakdown leave it undefined).
    expect(mapUsage(usage(10, 5, 0, 0, 0))).toEqual({ inputTokens: 10, outputTokens: 5 })
    expect(mapUsage(usage(10, 5))).not.toHaveProperty('reasoningTokens')
  })

  it('estimates reasoning tokens by content char-ratio when the provider gave no breakdown', () => {
    const think = { type: 'thinking' as const, thinking: 'x'.repeat(75) }
    const text = { type: 'text' as const, text: 'y'.repeat(25) }
    // 75/100 of 200 output tokens → 150 reasoning tokens.
    expect(withReasoningEstimate({ inputTokens: 10, outputTokens: 200 }, [think, text]).reasoningTokens).toBe(150)
    // No thinking content → unchanged.
    expect(withReasoningEstimate({ inputTokens: 10, outputTokens: 200 }, [text])).not.toHaveProperty('reasoningTokens')
    // Zero output → unchanged.
    expect(withReasoningEstimate({ inputTokens: 10, outputTokens: 0 }, [think, text])).not.toHaveProperty('reasoningTokens')
    // A provider-reported breakdown is never overwritten by the estimate.
    expect(withReasoningEstimate({ inputTokens: 10, outputTokens: 200, reasoningTokens: 7 }, [think, text]).reasoningTokens).toBe(7)
  })
})

describe('toStreamChunks completed tool-call arguments', () => {
  /**
   * One completed tool call as pi-ai reports it: the streamed argument text,
   * then the arguments pi-ai parsed from it (its truncating parse by default).
   */
  function toolCall(
    contentIndex: number,
    name: string,
    streamed: string[],
    parsed: unknown = parseStreamingJson(streamed.join('')),
  ): AssistantMessageEvent[] {
    const call = { type: 'toolCall' as const, id: `call-${contentIndex}`, name, arguments: {} }
    const partial = assistant({
      content: [...Array.from({ length: contentIndex }, () => ({ type: 'text' as const, text: '' })), call],
    })
    return [
      { type: 'toolcall_start', contentIndex, partial },
      ...streamed.map((delta): AssistantMessageEvent => ({ type: 'toolcall_delta', contentIndex, delta, partial })),
      // pi-ai types the arguments as an object, but its parser returns any JSON value.
      { type: 'toolcall_end', contentIndex, toolCall: { ...call, arguments: parsed as Record<string, unknown> }, partial },
    ]
  }

  function done(stopReason: 'stop' | 'length' | 'toolUse', overrides: Partial<AssistantMessage> = {}): AssistantMessageEvent {
    const content = [{ type: 'toolCall' as const, id: 'call-0', name: 'bash', arguments: {} }]
    return { type: 'done', reason: stopReason, message: assistant({ content, stopReason, ...overrides }) }
  }

  const truncated = '{"command": "echo "hola" && rm -rf build", "timeout": 5}'

  it.each(['toolUse', 'stop'] as const)('fails a %s response whose arguments pi-ai truncated', async (stopReason) => {
    expect(parseStreamingJson(truncated)).toEqual({ command: 'echo ' })
    const chunks = await collect(toStreamChunks(feed(
      ...toolCall(0, 'bash', [truncated.slice(0, 20), truncated.slice(20)]),
      done(stopReason, { usage: usage(3, 2) }),
    )))
    expect(chunks).toEqual([
      { type: 'block-start', index: 0, blockType: 'tool-call' },
      { type: 'tool-call-delta', index: 0, id: 'call-0', name: 'bash', argumentsDelta: truncated.slice(0, 20) },
      { type: 'tool-call-delta', index: 0, id: 'call-0', name: 'bash', argumentsDelta: truncated.slice(20) },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-0', name: 'bash', arguments: truncated } },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 2 } },
      {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message: expect.stringMatching(/^tool call "bash" arguments are not valid JSON: \S/) as unknown,
            code: INVALID_TOOL_ARGUMENTS_CODE,
          },
        },
      },
    ])
    expect(chunks.at(-1)).not.toHaveProperty('replayState')
  })

  it.each(['null', '[1]', '42'])('fails arguments that are the non-object JSON value %s', async (raw) => {
    const chunks = await collect(toStreamChunks(feed(...toolCall(0, 'bash', [raw]), done('toolUse'))))
    expect(chunks.at(-3)).toMatchObject({ type: 'block-end', block: { arguments: raw } })
    expect(chunks.at(-1)).toEqual({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { message: 'tool call "bash" arguments are not a JSON object', code: INVALID_TOOL_ARGUMENTS_CODE },
      },
    })
  })

  it('names the first invalid call when several are invalid', async () => {
    const chunks = await collect(toStreamChunks(feed(
      ...toolCall(0, 'valid', ['{"a":1}']),
      ...toolCall(1, 'first', ['[1]']),
      ...toolCall(2, 'second', ['{"a":']),
      done('toolUse'),
    )))
    expect(chunks.flatMap(chunk => chunk.type === 'block-end' ? [chunk.block] : [])).toEqual([
      { type: 'tool-call', id: 'call-0', name: 'valid', arguments: '{"a":1}' },
      { type: 'tool-call', id: 'call-1', name: 'first', arguments: '[1]' },
      { type: 'tool-call', id: 'call-2', name: 'second', arguments: '{"a":' },
    ])
    expect(chunks.at(-1)).toMatchObject({
      reason: { kind: 'error', failure: { message: 'tool call "first" arguments are not a JSON object' } },
    })
  })

  it('keeps a max-tokens cut so the assembler drops the incomplete call', async () => {
    const chunks = await collect(toStreamChunks(feed(...toolCall(0, 'bash', ['{"command":']), done('length'))))
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'max-tokens' },
      replayState: { stopReason: 'length', blocks: [] },
    })
  })

  it('keeps a context overflow over invalid arguments', async () => {
    const chunks = await collect(toStreamChunks(feed(
      ...toolCall(0, 'bash', ['{"command":']),
      done('stop', { usage: usage(101, 0) }),
    ), 100))
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } },
    })
  })

  it('keeps a provider failure that follows invalid arguments', async () => {
    const error = assistant({ stopReason: 'error', errorMessage: '503 upstream failure' })
    const chunks = await collect(toStreamChunks(feed(
      ...toolCall(0, 'bash', ['{"command":']),
      { type: 'error', reason: 'error', error },
    )))
    expect(chunks.at(-1)).toEqual({
      type: 'finish',
      reason: { kind: 'error', failure: { message: '503 upstream failure', code: 'SERVER' } },
    })
  })

  it.each([
    ['no argument text', []],
    ['blank argument text', ['', '  ']],
  ])('accepts a call with %s as a call without arguments', async (_label, streamed) => {
    const chunks = await collect(toStreamChunks(feed(...toolCall(0, 'bash', streamed), done('toolUse'))))
    expect(chunks.at(-3)).toEqual({
      type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call-0', name: 'bash', arguments: '{}' },
    })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' }, replayState: { blocks: [{ type: 'tool-call' }] } })
  })

  it('accepts string literals pi-ai repaired without dropping text', async () => {
    const raw = '{"command":"printf \'a\nb\'","path":"C:\\dir"}'
    const repaired = { command: 'printf \'a\nb\'', path: 'C:\\dir' }
    expect(() => { JSON.parse(raw) }).toThrow(SyntaxError)
    const chunks = await collect(toStreamChunks(feed(...toolCall(0, 'bash', [raw]), done('toolUse'))))
    expect(chunks.at(-3)).toMatchObject({ type: 'block-end', block: { arguments: JSON.stringify(repaired) } })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('keeps final arguments pi-ai took from outside an incomplete streamed prefix', async () => {
    // pi-ai's Responses path parses the provider's final arguments, which need
    // not extend the streamed deltas; the stream alone cannot judge that text.
    const chunks = await collect(toStreamChunks(feed(
      ...toolCall(0, 'bash', ['{"command":'], { command: 'ls' }),
      done('toolUse'),
    )))
    expect(chunks.at(-3)).toMatchObject({ type: 'block-end', block: { arguments: '{"command":"ls"}' } })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('forwards arguments a provider delivered without streaming them', async () => {
    const chunks = await collect(toStreamChunks(feed(...toolCall(0, 'bash', [], { command: 'ls' }), done('toolUse'))))
    expect(chunks.at(-3)).toMatchObject({ type: 'block-end', block: { arguments: '{"command":"ls"}' } })
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('fails closed when final arguments equal the truncating parse of an incomplete streamed prefix', async () => {
    // The stream cannot tell arguments the provider completed outside the
    // deltas from pi-ai's truncating parse of the same prefix.
    const chunks = await collect(toStreamChunks(feed(
      ...toolCall(0, 'bash', ['{"command":"ls"'], { command: 'ls' }),
      done('toolUse'),
    )))
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: INVALID_TOOL_ARGUMENTS_CODE } },
    })
  })

  it.each([
    ['a second object', '{"a":1}{"b":2}'],
    ['trailing text', '{"a":1} trailing'],
    ['a trailing comma', '{"a":1,}'],
  ])('fails arguments with %s even though the truncating parse yields an object', async (_label, raw) => {
    expect(parseStreamingJson(raw)).toEqual({ a: 1 })
    const chunks = await collect(toStreamChunks(feed(...toolCall(0, 'bash', [raw]), done('toolUse'))))
    expect(chunks.at(-3)).toMatchObject({ type: 'block-end', block: { arguments: raw } })
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: INVALID_TOOL_ARGUMENTS_CODE } },
    })
  })
})

describe('toStreamChunks edge branches', () => {
  it('omits the name field for tool calls whose partial carried an empty name', async () => {
    const blank = assistant({ content: [{ type: 'toolCall', id: 'x', name: '', arguments: {} }] })
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_start', contentIndex: 0, partial: blank },
      { type: 'toolcall_delta', contentIndex: 0, delta: '{}', partial: blank },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks[1]).toEqual({ type: 'tool-call-delta', index: 0, id: 'x', argumentsDelta: '{}' })
  })
})

describe('toStreamChunks defensive branches', () => {
  it('tolerates a toolcall_delta with no preceding toolcall_start', async () => {
    const chunks = await collect(toStreamChunks(feed(
      { type: 'toolcall_delta', contentIndex: 0, delta: '{}', partial: assistant() },
      { type: 'done', reason: 'stop', message: assistant() },
    )))
    expect(chunks[0]).toEqual({ type: 'tool-call-delta', index: 0, id: '', argumentsDelta: '{}' })
  })
})
