import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@neo/cordis'
import { AttachmentError, AttachmentId, AttachmentStore } from '@neo/attachment'
import type {
  FileAttachmentRef,
  ImageAttachmentLimits,
  ImageAttachmentRef,
  StoredFileAttachment,
  StoredImageAttachment,
} from '@neo/attachment'
import LlmRuntime, { CallId, createMessage, createUserMessage } from '@neo/llm'
import type { ContentBlock, FinishReason, GenerateOptions, Message } from '@neo/llm'
import * as LlmPiAi from '@neo/llm-pi-ai'
import { withVideoParts } from '../src/video-payload.ts'
import { assemble } from './assemble.ts'
import { closeMockServers, mockServer, textEvents } from './mock-server.ts'
import type { MockServer } from './mock-server.ts'

// The real module, with `withVideoParts` wrapped so one test can hand it a
// request body pi-ai would not build.
vi.mock('../src/video-payload.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/video-payload.ts')>()
  return { ...actual, withVideoParts: vi.fn(actual.withVideoParts) }
})

const KEY_ENV = 'PI_TEST_KEY'

const VIDEO_BYTES = Uint8Array.of(0x1A, 0x45, 0xDF, 0xA3, 0, 255, 128, 7)
const VIDEO_BASE64 = 'GkXfowD/gAc='

const VIDEO: FileAttachmentRef = {
  attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`),
  mediaType: 'video/x-matroska',
  bytes: VIDEO_BYTES.byteLength,
  name: 'clip.mkv',
}

/** A reference whose read does not settle until the caller cancels it. */
const SLOW_VIDEO: FileAttachmentRef = { ...VIDEO, attachmentId: AttachmentId(`sha256:${'c'.repeat(64)}`) }

/** A reference whose stored file is one byte longer than the reference says. */
const LONGER_VIDEO: FileAttachmentRef = { ...VIDEO, attachmentId: AttachmentId(`sha256:${'d'.repeat(64)}`) }

/** A reference whose stored file fails the store's integrity check. */
const CORRUPT_VIDEO: FileAttachmentRef = { ...VIDEO, attachmentId: AttachmentId(`sha256:${'e'.repeat(64)}`) }

const IMAGE: ImageAttachmentRef = {
  attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
  mediaType: 'image/png',
  bytes: 1,
  width: 1,
  height: 1,
}

/** Every file reference the store was asked for, so a refusal can show it read nothing. */
const fileReads: FileAttachmentRef[] = []

class MemoryAttachmentStore extends AttachmentStore {
  readonly imageLimits: ImageAttachmentLimits = {
    maxImageBytes: 1,
    maxImagesPerMessage: 1,
    maxMessageImageBytes: 1,
    maxImagePixels: 1,
    mediaTypes: ['image/png'],
  }

  readonly fileLimits = { maxFileBytes: 1024 }

  validateImage(): Promise<void> { return Promise.reject(new Error('not used')) }
  saveImage(): Promise<never> { return Promise.reject(new Error('not used')) }
  saveFile(): Promise<never> { return Promise.reject(new Error('not used')) }

  readImage(ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
    return Promise.resolve({ ref, data: Uint8Array.of(1) })
  }

  readFile(ref: FileAttachmentRef, signal?: AbortSignal): Promise<StoredFileAttachment> {
    fileReads.push(ref)
    switch (ref.attachmentId) {
      case SLOW_VIDEO.attachmentId:
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => { reject(signal.reason as Error) })
        })
      case LONGER_VIDEO.attachmentId:
        // A store that does not check its bytes against the reference.
        return Promise.resolve({ ref, data: Uint8Array.of(...VIDEO_BYTES, 0) })
      case CORRUPT_VIDEO.attachmentId:
        return Promise.reject(new AttachmentError('attachment bytes do not match their reference', 'ATTACHMENT_CORRUPT'))
      default:
        return Promise.resolve({ ref, data: VIDEO_BYTES })
    }
  }
}

const WATCHER = { id: 'acme-watch', contextWindow: 65_536, maxTokens: 4096, input: ['text', 'image', 'video'] } as const
const READER = { id: 'acme-read', contextWindow: 65_536, maxTokens: 4096 } as const

/**
 * A hand-declared chat-completions route with one model that declares video
 * and one that does not, plus the attachment store unless a test leaves it out.
 */
async function boot(
  server: MockServer,
  route: LlmPiAi.PiAiProviderProfile = {},
  mountAttachments = true,
): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmPiAi, {
    providers: {
      'acme-gateway': {
        apiKeyEnv: KEY_ENV,
        api: 'openai-completions',
        baseURL: `${server.url}/v1`,
        videoInputMaxBytes: VIDEO_BYTES.byteLength,
        models: [{ ...WATCHER, input: [...WATCHER.input] }, { ...READER }],
        ...route,
      },
      // The same endpoint behind a protocol that carries no video.
      'acme-messages': {
        apiKeyEnv: KEY_ENV,
        api: 'anthropic-messages',
        baseURL: server.url,
        models: [{ ...READER }],
      },
    },
  })
  if (mountAttachments) await ctx.plugin(MemoryAttachmentStore)
  return ctx
}

const text = (value: string): ContentBlock => ({ type: 'text', text: value })
const video: ContentBlock = { type: 'video', attachment: VIDEO }

function user(content: ContentBlock[]): Message {
  return createUserMessage({ content, source: { kind: 'plugin', plugin: 'test' } })
}

/** The question a video-watching tool asks: text, the video, text. */
const QUESTION = [text('Watch this clip.'), video, text('What happens at the end?')]

function assistant(content: ContentBlock[]): Message {
  return createMessage({ role: 'assistant', content, source: { kind: 'plugin', plugin: 'test' } })
}

/** Ask about a video on the declared route and return how the request finished. */
async function watch(
  ctx: Context,
  messages: Message[],
  target: { provider?: string; model?: string } = {},
): Promise<FinishReason> {
  const result = await assemble(ctx, {
    provider: target.provider ?? 'acme-gateway',
    model: target.model ?? WATCHER.id,
    purpose: 'video-watch',
    messages,
  })
  return result.finish
}

/** Send a request of another purpose, or of none, on the declared route. */
async function ask(
  ctx: Context,
  messages: Message[],
  purpose?: GenerateOptions['purpose'],
  model: string = WATCHER.id,
): Promise<FinishReason> {
  const result = await assemble(ctx, {
    provider: 'acme-gateway',
    model,
    ...purpose === undefined ? {} : { purpose },
    messages,
  })
  return result.finish
}

/** The `messages` array of one request body the server received. */
function sentMessages(server: MockServer, index = 0): unknown {
  return (server.requests[index] as { messages?: unknown }).messages
}

beforeEach(() => {
  vi.stubEnv(KEY_ENV, 'test-key')
  fileReads.length = 0
  vi.mocked(withVideoParts).mockClear()
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await closeMockServers()
})

describe('video input on a chat-completions route', () => {
  it('sends the file as one input_video part, in the order of the message\u2019s blocks', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await boot(server)

    const result = await assemble(ctx, {
      provider: 'acme-gateway',
      model: WATCHER.id,
      purpose: 'video-watch',
      system: 'You describe videos.',
      messages: [user(QUESTION)],
    })

    expect(result.finish).toEqual({ kind: 'stop' })
    expect(result.message.content).toEqual([{ type: 'text', text: 'hello' }])
    expect(server.paths).toEqual(['/v1/chat/completions'])
    expect(server.requests[0]).toMatchObject({ model: WATCHER.id, stream: true })
    expect(sentMessages(server)).toEqual([
      { role: 'system', content: 'You describe videos.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Watch this clip.' },
          { type: 'input_video', input_video: { data: VIDEO_BASE64 } },
          { type: 'text', text: 'What happens at the end?' },
        ],
      },
    ])
    expect(fileReads).toEqual([VIDEO])
  })

  it('writes the video into its own message and leaves the earlier ones as pi-ai built them', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await boot(server)

    // The image sends the request down the conversion path that resolves
    // attachments, which is where a video block is told apart from the rest.
    const finish = await watch(ctx, [
      user([text('Here is a still.'), { type: 'image', attachment: IMAGE }]),
      assistant([text('A red square.')]),
      user([video, text('And this clip?')]),
    ])

    expect(finish).toEqual({ kind: 'stop' })
    expect(sentMessages(server)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Here is a still.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } },
        ],
      },
      { role: 'assistant', content: 'A red square.' },
      {
        role: 'user',
        content: [
          { type: 'input_video', input_video: { data: VIDEO_BASE64 } },
          { type: 'text', text: 'And this clip?' },
        ],
      },
    ])
  })


  it('writes the video into its own message when pi-ai adds a user message for a tool result\u2019s image', async () => {
    // A tool message carries text only on this protocol, so pi-ai sends the
    // image of a tool result in a user message it adds after it. That is the
    // one user message of a request body that no harness message stands for,
    // and it sits before the video's message.
    const call = CallId('call-1')
    const history = [
      user([text('Take a screenshot.')]),
      assistant([{ type: 'tool-call', id: call, name: 'screenshot', arguments: '{}' }]),
      user([{ type: 'tool-result', toolCallId: call, content: [text('captured'), { type: 'image', attachment: IMAGE }] }]),
    ]
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = await boot(server)

    expect(await watch(ctx, [...history, user([text('Now watch this clip.'), video])])).toEqual({ kind: 'stop' })
    expect(await ask(ctx, [...history, user([text('Now watch this clip.')])])).toEqual({ kind: 'stop' })

    const sent = sentMessages(server) as { role: string; content: unknown }[]
    expect(sent.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'user', 'user'])
    expect(sent.at(-1)).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Now watch this clip.' },
        { type: 'input_video', input_video: { data: VIDEO_BASE64 } },
      ],
    })
    // The message pi-ai added holds the image and nothing of the video,
    expect(sent.at(-2)).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Attached image(s) from tool result:' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AQ==' } },
      ],
    })
    // and everything before the video's message is what the same history is sent as without a video.
    expect(sent.slice(0, -1)).toEqual((sentMessages(server, 1) as unknown[]).slice(0, -1))
  })

  it('cleans an unpaired surrogate in the video\u2019s message by replacing it, where pi-ai removes one', async () => {
    const lone = `a${String.fromCharCode(0xD800)}b`
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = await boot(server)

    await ask(ctx, [user([text(lone)])])
    await watch(ctx, [user([text(lone), video])])

    // Both are well-formed, which is what a provider needs. They differ
    // because the video's message is written by this adapter and not by pi-ai.
    expect(sentMessages(server, 0)).toEqual([{ role: 'user', content: 'ab' }])
    expect(sentMessages(server, 1)).toEqual([{
      role: 'user',
      content: [{ type: 'text', text: 'a\uFFFDb' }, { type: 'input_video', input_video: { data: VIDEO_BASE64 } }],
    }])
  })
})

describe('a video block in a request of another purpose', () => {
  const CALL = CallId('call-1')

  /** Requests that hold a video block in each place one can sit, built with the block or without it. */
  const placements: [string, (videos: ContentBlock[]) => Message[]][] = [
    ['in the last user message', videos => [
      user([text('Watch this clip.'), ...videos, text('What happens at the end?')]),
    ]],
    ['in an earlier message', videos => [
      user([text('Here it is.'), ...videos]),
      assistant([text('Noted.')]),
      user([text('And then?')]),
    ]],
    ['inside a tool result', videos => [
      user([text('Look it up.')]),
      assistant([{ type: 'tool-call', id: CALL, name: 'lookup', arguments: '{}' }]),
      user([{ type: 'tool-result', toolCallId: CALL, content: [text('found'), ...videos] }]),
    ]],
    ['beside an image', videos => [
      user([text('Here is a still.'), { type: 'image', attachment: IMAGE }, ...videos]),
    ]],
  ]
  const purposes: [string, GenerateOptions['purpose']][] = [
    ['a conversation request', undefined],
    ['a compaction request', 'compaction'],
  ]
  const cases = purposes.flatMap(([kind, purpose]) =>
    placements.map(([place, build]) => [kind, place, purpose, build] as const))

  it.each(cases)('%s leaves out a video %s, unread', async (_kind, _place, purpose, build) => {
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = await boot(server)

    expect(await ask(ctx, build([video]), purpose)).toEqual({ kind: 'stop' })
    expect(await ask(ctx, build([]), purpose)).toEqual({ kind: 'stop' })

    // The request went out, and the block changed nothing in it: the body is
    // the one the same request has without the block.
    expect(server.requests).toHaveLength(2)
    expect(server.requests[0]).toEqual(server.requests[1])
    expect(JSON.stringify(server.requests[0])).not.toContain('input_video')
    // Nothing looked at the block: its file was not read, and no position
    // was validated, or the misplaced ones above would have been refused.
    expect(fileReads).toEqual([])
    expect(withVideoParts).not.toHaveBeenCalled()
  })

  it('leaves it out on a model that declared no video, and without an attachment service', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await boot(server, {}, false)

    expect(await ask(ctx, [user(QUESTION)], undefined, READER.id)).toEqual({ kind: 'stop' })

    expect(sentMessages(server)).toEqual([{ role: 'user', content: 'Watch this clip.What happens at the end?' }])
  })
})

describe('video input refused before any provider request', () => {
  /** Run one request that must be refused and return its failure message. */
  async function refusal(
    messages: Message[],
    target: { provider?: string; model?: string } = {},
    route: LlmPiAi.PiAiProviderProfile = {},
    mountAttachments = true,
  ): Promise<string> {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await boot(server, route, mountAttachments)
    const finish = await watch(ctx, messages, target)
    // No request reached the endpoint, and no video was read for one.
    expect(server.requests).toEqual([])
    expect(fileReads).toEqual([])
    if (finish.kind !== 'error') throw new Error(`expected a refusal, got ${finish.kind}`)
    expect(finish.failure.code).toBe('UNSUPPORTED_CONTENT')
    return finish.failure.message
  }

  it('refuses a video anywhere but the one position it is sent from', async () => {
    expect(await refusal([user(QUESTION), user([text('And then?')])]))
      .toBe('pi-ai video input must be in the last user message of the request; message 1 of 2 (user) carries one')
    expect(await refusal([
      user([text('Watch.')]),
      assistant([video]),
    ])).toBe('pi-ai video input must be in the last user message of the request; message 2 of 2 (assistant) carries one')
    expect(await refusal([user([
      text('Watch.'),
      { type: 'tool-result', toolCallId: CallId('call-1'), content: [video] },
    ])])).toBe('pi-ai video input must be a top-level block of the last user message; a tool result in it carries one')
    expect(await refusal([user([text('Compare.'), video, video])]))
      .toBe('pi-ai video input is limited to one video a request; the last user message carries 2')
    expect(await refusal([user([video])]))
      .toBe('pi-ai video input needs text beside it; its message carries no text')
  })

  it('refuses a video-watch request that carries no video', async () => {
    // The caller asked about a video and sent none; an answer would be about nothing.
    expect(await refusal([user([text('What happens at the end?')])])).toBe('pi-ai video-watch request carries no video')
    expect(await refusal([])).toBe('pi-ai video-watch request carries no video')
  })

  it('runs the image checks of any request before the video checks', async () => {
    const both = [user([text('Compare.'), { type: 'image', attachment: IMAGE }, video])]

    // On a model that takes both, the video rule is the one that answers.
    expect(await refusal(both))
      .toBe('pi-ai video input is sent beside text only; its message also carries a "image" block')
    // A model without `image`, and a missing attachment service, are reported as the image's.
    expect(await refusal(both, { model: READER.id })).toBe('pi-ai model "acme-read" does not support image input')
    expect(await refusal(both, {}, {}, false)).toBe('pi-ai image input requires the durable attachment service')
  })

  it('refuses a model whose wire protocol carries no video', async () => {
    expect(await refusal([user(QUESTION)], { provider: 'acme-messages', model: READER.id }))
      .toBe('pi-ai model "acme-read" speaks anthropic-messages; video input is sent on openai-completions only')
  })

  it('refuses a model that did not declare video', async () => {
    expect(await refusal([user(QUESTION)], { model: READER.id }))
      .toBe('pi-ai model "acme-read" does not support video input')
  })

  it('refuses a video when no attachment service can read it', async () => {
    expect(await refusal([user(QUESTION)], {}, {}, false))
      .toBe('pi-ai video input requires the durable attachment service')
  })

  it('refuses a file larger than the route\u2019s limit, and takes one of exactly that size', async () => {
    expect(await refusal([user(QUESTION)], {}, { videoInputMaxBytes: VIDEO_BYTES.byteLength - 1 }))
      .toBe('pi-ai video input of 8 bytes exceeds the videoInputMaxBytes of provider "acme-gateway", 7')

    const server = await mockServer([{ events: textEvents }])
    const ctx = await boot(server, { videoInputMaxBytes: VIDEO_BYTES.byteLength })
    expect(await watch(ctx, [user(QUESTION)])).toEqual({ kind: 'stop' })
    expect(server.requests).toHaveLength(1)
  })

  it('refuses a stored file larger than the limit when its reference claimed less', async () => {
    // The reference passes the check made before the read. The bytes that
    // came back are what would be sent, so the limit is applied to them too.
    const server = await mockServer([{ events: textEvents }])
    const ctx = await boot(server)

    const finish = await watch(ctx, [user([text('Watch.'), { type: 'video', attachment: LONGER_VIDEO }])])

    expect(finish).toEqual({
      kind: 'error',
      failure: {
        code: 'UNSUPPORTED_CONTENT',
        message: 'pi-ai video input of 9 bytes exceeds the videoInputMaxBytes of provider "acme-gateway", 8',
      },
    })
    expect(fileReads).toEqual([LONGER_VIDEO])
    expect(server.requests).toEqual([])
  })

  it('sends nothing when the file cannot be read, and reports the store\u2019s message without its code', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await boot(server)

    const finish = await watch(ctx, [user([text('Watch.'), { type: 'video', attachment: CORRUPT_VIDEO }])])

    // The store's `ATTACHMENT_CORRUPT` does not reach the finish. The seam
    // keeps the code of a `HarnessError` only, and `AttachmentError` is not
    // one, so the failure is `UNKNOWN` with the store's message.
    expect(finish).toEqual({
      kind: 'error',
      failure: { code: 'UNKNOWN', message: 'attachment bytes do not match their reference' },
    })
    expect(fileReads).toEqual([CORRUPT_VIDEO])
    expect(server.requests).toEqual([])
  })

  it('stops the request, and keeps the error code, when the body has no message to write the video into', async () => {
    const actual = await vi.importActual<typeof import('../src/video-payload.ts')>('../src/video-payload.ts')
    // pi-ai always builds a user message for the video's text, so the body
    // that makes the real function refuse is supplied here.
    vi.mocked(withVideoParts).mockImplementationOnce((_payload, parts) =>
      actual.withVideoParts({ model: WATCHER.id, messages: [{ role: 'system', content: 'no user message' }] }, parts))
    const server = await mockServer([{ events: textEvents }])
    const ctx = await boot(server)

    const finish = await watch(ctx, [user(QUESTION)])

    // pi-ai would report the hook's throw as a failure without a code; the
    // adapter reports the error the hook threw.
    expect(finish).toEqual({
      kind: 'error',
      failure: {
        code: 'UNSUPPORTED_CONTENT',
        message: 'pi-ai video input could not be placed: the request body has no user message; the request was not sent',
      },
    })
    expect(server.requests).toEqual([])
  })

  it('stops the request on any failure to write the video, coded or not', async () => {
    // A throw is what keeps pi-ai from sending the body it built, which holds
    // the message's text and no video. A failure the adapter did not code
    // takes pi-ai's own error path and stops the request the same way.
    vi.mocked(withVideoParts).mockImplementationOnce(() => { throw new TypeError('the body could not be rewritten') })
    const server = await mockServer([{ events: textEvents }])
    const ctx = await boot(server)

    const finish = await watch(ctx, [user(QUESTION)])

    expect(finish).toEqual({ kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'the body could not be rewritten' } })
    expect(server.requests).toEqual([])
  })

  it('passes the caller\u2019s cancellation to the attachment read', async () => {
    const server = await mockServer([{ events: textEvents }])
    const ctx = await boot(server)
    const controller = new AbortController()

    const pending = assemble(ctx, {
      provider: 'acme-gateway',
      model: WATCHER.id,
      purpose: 'video-watch',
      messages: [user([text('Watch.'), { type: 'video', attachment: SLOW_VIDEO }])],
      signal: controller.signal,
    })
    await vi.waitFor(() => { expect(fileReads).toEqual([SLOW_VIDEO]) })
    controller.abort(new Error('the tool call was cancelled'))

    expect((await pending).finish).toMatchObject({ kind: 'aborted', failure: { code: 'ABORTED' } })
    expect(server.requests).toEqual([])
  })
})

describe('the output cap of a video request', () => {
  it('is cut to the context window by an estimate that does not count the video', async () => {
    // pi-ai lowers the cap to what its estimate leaves of the context window,
    // and estimates from its own Context, which holds this message's text and
    // not its video. So the cap is the one the same request gets without the
    // video, however many tokens the video costs.
    const small = { id: 'acme-small', contextWindow: 6000, maxTokens: 4096, input: ['text', 'video'] as const }
    const server = await mockServer([{ events: textEvents }, { events: textEvents }])
    const ctx = await boot(server, { models: [{ ...small, input: [...small.input] }] })

    await watch(ctx, [user(QUESTION)], { model: small.id })
    await ask(ctx, [user([text('Watch this clip.'), text('What happens at the end?')])], undefined, small.id)

    // 6000 of context, less pi-ai's 4096 reserve and its 10-token estimate of the text.
    expect(server.requests[0]).toMatchObject({ max_completion_tokens: 1894 })
    expect(server.requests[1]).toMatchObject({ max_completion_tokens: 1894 })
  })
})
