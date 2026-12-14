/** Completed tool-call arguments from real pi-ai wire parsing, read through the public runtime. */

import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@neo/cordis'
import LlmRuntime, { BlockAssembler, INVALID_TOOL_ARGUMENTS_CODE } from '@neo/llm'
import type { StreamChunk } from '@neo/llm'
import { PiAiAdapter } from '@neo/llm-pi-ai'
import { resolveProfiles } from '../src/config.ts'
import { closeMockServers, mockServer } from './mock-server.ts'

afterEach(closeMockServers)

type Api = 'openai-completions' | 'openai-responses'

/** One Chat Completions tool call whose argument text arrives in the given pieces. */
function completionsEvents(pieces: string[], stop: 'tool_calls' | 'length' = 'tool_calls'): string[] {
  const [first = '', ...rest] = pieces
  return [
    JSON.stringify({ choices: [{ index: 0, delta: {
      role: 'assistant', content: 'before tool',
      tool_calls: [{ index: 0, id: 'call_0', type: 'function', function: { name: 'bash', arguments: first } }],
    }, finish_reason: null }] }),
    ...rest.map(piece => JSON.stringify({ choices: [{ index: 0, delta: {
      tool_calls: [{ index: 0, function: { arguments: piece } }],
    }, finish_reason: null }] })),
    JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: stop }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
    '[DONE]',
  ]
}

/** One Responses function call that streams `streamed` and then reports `final` as its completed arguments. */
function responsesEvents(streamed: string, final = streamed): string[] {
  const item = { type: 'function_call', call_id: 'call_0', id: 'item_0', name: 'bash', arguments: final }
  return [
    JSON.stringify({ type: 'response.created', response: { id: 'response_0' } }),
    JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '' } }),
    JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 0, delta: streamed }),
    JSON.stringify({ type: 'response.output_item.done', output_index: 0, item }),
    JSON.stringify({ type: 'response.completed', response: {
      id: 'response_0', status: 'completed', output: [item],
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    } }),
  ]
}

async function collect(api: Api, events: string[]): Promise<{ chunks: StreamChunk[]; assembler: BlockAssembler }> {
  const server = await mockServer([{ events }])
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(LlmRuntime)
  ctx.effect(() => ctx.llm.registerAdapter(['fixture'], new PiAiAdapter({
    profiles: () => resolveProfiles({ fixture: { api, baseURL: server.url, models: [{ id: 'm' }] } }),
    resolveApiKey: () => Promise.resolve('fixture-key'),
  })))
  const chunks: StreamChunk[] = []
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream({ provider: 'fixture', model: 'm', messages: [] })) {
    chunks.push(chunk)
    assembler.push(chunk)
  }
  return { chunks, assembler }
}

const truncated = '{"command": "echo "hola" && rm -rf build", "timeout": 5}'

describe('completed tool-call arguments through the public runtime', () => {
  it.each([
    ['openai-completions', completionsEvents([truncated.slice(0, 20), truncated.slice(20)])],
    ['openai-responses', responsesEvents(truncated)],
  ] as const)('%s fails arguments pi-ai can only parse by truncating them', async (api, events) => {
    const { chunks, assembler } = await collect(api, [...events])
    expect(assembler.finish).toEqual({
      kind: 'error',
      failure: {
        message: expect.stringMatching(/^tool call "bash" arguments are not valid JSON: \S/) as unknown,
        code: INVALID_TOOL_ARGUMENTS_CODE,
      },
    })
    expect(assembler.replayState).toBeUndefined()
    expect(chunks.filter(chunk => chunk.type === 'finish')).toHaveLength(1)
    // The failed attempt records the text the model produced, never pi-ai's truncated object.
    expect(chunks).toContainEqual(expect.objectContaining({
      type: 'block-end', block: expect.objectContaining({ type: 'tool-call', name: 'bash', arguments: truncated }) as unknown,
    }))
  })

  it.each(['null', '[]', '42'])('fails non-object completed arguments %s', async (raw) => {
    const { assembler } = await collect('openai-completions', completionsEvents([raw]))
    expect(assembler.finish).toEqual({
      kind: 'error',
      failure: { message: 'tool call "bash" arguments are not a JSON object', code: INVALID_TOOL_ARGUMENTS_CODE },
    })
    expect(assembler.replayState).toBeUndefined()
  })

  it.each([
    ['no argument text', [''], '{}'],
    ['an empty object', ['{}'], '{}'],
    ['complete arguments split across deltas', ['{"command":', '"ls"}'], '{"command":"ls"}'],
  ])('accepts a call with %s', async (_label, pieces, expected) => {
    const { assembler } = await collect('openai-completions', completionsEvents(pieces))
    expect(assembler.finish).toEqual({ kind: 'tool-calls' })
    expect(assembler.blocks()).toContainEqual({ type: 'tool-call', id: 'call_0', name: 'bash', arguments: expected })
    expect(assembler.replayState).toBeDefined()
  })

  it('keeps a max-tokens cut and prunes its incomplete call', async () => {
    const { assembler } = await collect('openai-completions', completionsEvents(['{"command":'], 'length'))
    expect(assembler.finish).toEqual({ kind: 'max-tokens' })
    expect(assembler.blocks()).toEqual([{ type: 'text', text: 'before tool' }])
    expect(assembler.replayState).toMatchObject({ stopReason: 'length', blocks: [{ type: 'text' }] })
  })

  it('accepts valid final Responses arguments that replace an incomplete streamed prefix', async () => {
    const { assembler } = await collect('openai-responses', responsesEvents('{"command":', '{"command":"ls"}'))
    expect(assembler.finish).toEqual({ kind: 'tool-calls' })
    expect(assembler.blocks()).toEqual([{ type: 'tool-call', id: 'call_0|item_0', name: 'bash', arguments: '{"command":"ls"}' }])
  })
})
