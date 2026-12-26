import { describe, expect, it } from 'vitest'
import { AttachmentId } from '@neo/attachment'
import type { FileAttachmentRef, ImageAttachmentRef } from '@neo/attachment'
import { CallId, createMessage, createUserMessage, deepFreeze, LlmError } from '@neo/llm'
import type { ContentBlock, Message } from '@neo/llm'
import { findVideoRequest, videoMessageParts, withVideoParts } from '../src/video-payload.ts'
import type { VideoMessagePart } from '../src/video-payload.ts'

const VIDEO: FileAttachmentRef = {
  attachmentId: AttachmentId(`sha256:${'b'.repeat(64)}`),
  mediaType: 'video/x-matroska',
  bytes: 5,
}

const IMAGE: ImageAttachmentRef = {
  attachmentId: AttachmentId(`sha256:${'a'.repeat(64)}`),
  mediaType: 'image/png',
  bytes: 1,
  width: 1,
  height: 1,
}

const video: ContentBlock = { type: 'video', attachment: VIDEO }
const text = (value: string): ContentBlock => ({ type: 'text', text: value })

function user(content: ContentBlock[]): Message {
  return createUserMessage({ content, source: { kind: 'plugin', plugin: 'test' } })
}

function history(role: 'system' | 'assistant', content: ContentBlock[]): Message {
  return createMessage({ role, content, source: { kind: 'plugin', plugin: 'test' } })
}

/** The message of the `UNSUPPORTED_CONTENT` error `run` throws; anything else fails the test. */
function refused(run: () => unknown): string {
  try {
    run()
  } catch (error: unknown) {
    if (error instanceof LlmError && error.code === 'UNSUPPORTED_CONTENT') return error.message
    throw error
  }
  throw new Error('nothing was refused')
}

/** The message a misplaced video is refused with. */
function refusal(messages: Message[]): string {
  return refused(() => findVideoRequest(messages))
}

describe('where a request may carry a video', () => {
  it('finds none in a request without one', () => {
    expect(findVideoRequest([])).toBeUndefined()
    expect(findVideoRequest([history('assistant', [text('no user message at all')])])).toBeUndefined()
    // Blocks that are not text are ordinary in a message without a video.
    expect(findVideoRequest([user([
      text('look'),
      { type: 'image', attachment: IMAGE },
      { type: 'tool-result', toolCallId: CallId('call-1'), content: [text('done')] },
    ])])).toBeUndefined()
  })

  it('takes one video in the last user message and keeps the text on each side of it', () => {
    expect(findVideoRequest([
      user([text('an earlier turn')]),
      history('assistant', [text('an earlier answer')]),
      user([text('Watch this. '), text('It is short.'), video, text('What happens at the end?')]),
      // A message after it is acceptable when it is not sent with the user role.
      history('assistant', [text('a prefilled answer')]),
    ])).toEqual({
      attachment: VIDEO,
      before: ['Watch this. ', 'It is short.'],
      after: ['What happens at the end?'],
    })
    expect(findVideoRequest([user([video, text('describe it')])]))
      .toEqual({ attachment: VIDEO, before: [], after: ['describe it'] })
  })

  it('cleans the text and leaves out what cleaning empties', () => {
    const loneSurrogate = String.fromCharCode(0xD83D)
    expect(findVideoRequest([user([
      text(String.fromCharCode(0)),
      text(`what${String.fromCharCode(0)} is${loneSurrogate} this?`),
      video,
      text(''),
    ])])).toEqual({ attachment: VIDEO, before: ['what is\uFFFD this?'], after: [] })
  })

  it('refuses a video outside the last user message', () => {
    expect(refusal([user([text('watch'), video]), user([text('and then?')])]))
      .toBe('pi-ai video input must be in the last user message of the request; message 1 of 2 (user) carries one')
    expect(refusal([history('assistant', [video])]))
      .toBe('pi-ai video input must be in the last user message of the request; message 1 of 1 (assistant) carries one')
    expect(refusal([user([text('watch'), video]), history('system', [text('rules'), video])]))
      .toBe('pi-ai video input must be in the last user message of the request; message 2 of 2 (system) carries one')
    // A video nested in an earlier message is found the same way.
    expect(refusal([
      user([{ type: 'tool-result', toolCallId: CallId('call-1'), content: [video] }]),
      user([text('what was that?')]),
    ])).toBe('pi-ai video input must be in the last user message of the request; message 1 of 2 (user) carries one')
  })

  it('refuses a video inside a tool result of the last user message', () => {
    const nested: ContentBlock = {
      type: 'tool-result',
      toolCallId: CallId('call-1'),
      content: [{ type: 'tool-result', toolCallId: CallId('call-2'), content: [video] }],
    }
    const message = 'pi-ai video input must be a top-level block of the last user message; a tool result in it carries one'
    expect(refusal([user([text('watch'), nested])])).toBe(message)
    expect(refusal([user([text('watch'), video, nested])])).toBe(message)
  })

  it('refuses a second video, a block that is not text, and a video without text', () => {
    expect(refusal([user([text('compare'), video, video])]))
      .toBe('pi-ai video input is limited to one video a request; the last user message carries 2')
    expect(refusal([user([text('compare'), { type: 'image', attachment: IMAGE }, video])]))
      .toBe('pi-ai video input is sent beside text only; its message also carries a "image" block')
    expect(refusal([user([
      text('watch'),
      video,
      { type: 'tool-result', toolCallId: CallId('call-1'), content: [text('done')] },
      { type: 'file', attachment: VIDEO },
    ])])).toBe('pi-ai video input is sent beside text only; its message also carries a "tool-result" block')
    expect(refusal([user([video])])).toBe('pi-ai video input needs text beside it; its message carries no text')
    expect(refusal([user([text(''), video, text(String.fromCharCode(0))])]))
      .toBe('pi-ai video input needs text beside it; its message carries no text')
  })

  it('refuses a video when a system message follows its message', () => {
    // The adapter sends an in-history system message with the user role, so
    // the request body's last user message would be that one, not the video's.
    expect(refusal([user([text('watch'), video]), history('system', [text('answer briefly')])]))
      .toBe('pi-ai video input must be in the last message sent with the user role; a system message follows it,'
        + ' and an in-history system message is sent with that role')
  })
})

describe('the content parts of the video\u2019s message', () => {
  it('orders the parts as the blocks were and encodes the whole file', () => {
    const data = Uint8Array.of(0, 1, 2, 250, 255)
    expect(videoMessageParts({ attachment: VIDEO, before: ['Watch this.'], after: ['What happens?', 'Be brief.'] }, data))
      .toEqual([
        { type: 'text', text: 'Watch this.' },
        { type: 'input_video', input_video: { data: 'AAEC+v8=' } },
        { type: 'text', text: 'What happens?' },
        { type: 'text', text: 'Be brief.' },
      ])
  })

  it('encodes exactly the bytes of a view into a larger buffer', () => {
    // A store may hand back a view; the bytes around it are not the file's.
    const view = Uint8Array.of(9, 9, 1, 2, 3, 9).subarray(2, 5)
    expect(videoMessageParts({ attachment: VIDEO, before: [], after: ['?'] }, view)[0])
      .toEqual({ type: 'input_video', input_video: { data: 'AQID' } })
  })
})

describe('writing the video into a request body', () => {
  const parts: VideoMessagePart[] = [
    { type: 'text', text: 'Watch this.' },
    { type: 'input_video', input_video: { data: 'AAEC' } },
    { type: 'text', text: 'What happens?' },
  ]

  it('replaces a string content', () => {
    expect(withVideoParts({
      model: 'm',
      stream: true,
      messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: 'Watch this.What happens?' }],
    }, parts)).toEqual({
      model: 'm',
      stream: true,
      messages: [{ role: 'system', content: 'rules' }, { role: 'user', content: parts }],
    })
  })

  it('replaces an array content and keeps the message\u2019s other fields', () => {
    expect(withVideoParts({
      messages: [{
        role: 'user',
        name: 'operator',
        content: [{ type: 'text', text: 'Watch this.' }, { type: 'image_url', image_url: { url: 'data:,' } }],
      }],
    }, parts)).toEqual({ messages: [{ role: 'user', name: 'operator', content: parts }] })
  })

  it('writes into the last user message only', () => {
    const earlier = { role: 'user', content: 'an earlier turn' }
    const answer = { role: 'assistant', content: 'an earlier answer' }
    const prefill = { role: 'assistant', content: 'It shows' }
    const body = withVideoParts({
      messages: [earlier, answer, { role: 'user', content: 'Watch this.What happens?' }, prefill],
    }, parts)
    expect(body.messages).toEqual([earlier, answer, { role: 'user', content: parts }, prefill])
    // The messages it did not write are the very objects pi-ai built.
    const messages = body.messages as unknown[]
    expect(messages[0]).toBe(earlier)
    expect(messages[1]).toBe(answer)
    expect(messages[3]).toBe(prefill)
  })

  it('mutates neither the body it is given nor the parts', () => {
    // Frozen all the way down: a write anywhere in the input would throw.
    const body = deepFreeze({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Watch this.What happens?' }] }],
    })
    const frozenParts = deepFreeze(structuredClone(parts))
    const before = structuredClone(body)

    const written = withVideoParts(body, frozenParts)

    expect(body).toEqual(before)
    expect(written).not.toBe(body)
    expect(written.messages).not.toBe(body.messages)
    const [message] = written.messages as { content: unknown }[]
    expect(message?.content).toEqual(parts)
    // A copy, so a later write to the body cannot reach the caller's parts.
    expect(message?.content).not.toBe(frozenParts)
  })

  it('throws instead of returning a body without the video', () => {
    const unplaced = (payload: unknown): string => refused(() => withVideoParts(payload, parts))
    const noMessages = 'pi-ai video input could not be placed: the request body has no messages array;'
      + ' the request was not sent'
    const noUser = 'pi-ai video input could not be placed: the request body has no user message;'
      + ' the request was not sent'

    expect(unplaced(undefined)).toBe(noMessages)
    expect(unplaced(null)).toBe(noMessages)
    expect(unplaced('a string body')).toBe(noMessages)
    expect(unplaced({ model: 'm' })).toBe(noMessages)
    // The Responses body, which pi-ai also passes to this hook, has no `messages`.
    expect(unplaced({ model: 'm', input: [{ role: 'user', content: 'Watch this.' }] })).toBe(noMessages)
    expect(unplaced({ messages: { role: 'user' } })).toBe(noMessages)
    expect(unplaced({ messages: [] })).toBe(noUser)
    expect(unplaced({ messages: [{ role: 'system', content: 'rules' }, { role: 'assistant', content: 'hi' }] }))
      .toBe(noUser)
    expect(unplaced({ messages: [null, 'user', ['user']] })).toBe(noUser)
  })
})
