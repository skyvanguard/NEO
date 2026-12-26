/**
 * Video input for a chat-completions request.
 *
 * Only a `video-watch` request sends a video. pi-ai's Context has text and
 * image content only, and its chat-completions converter writes every non-text
 * user item as `image_url`, so a video cannot travel through the Context. The
 * message's text still does. The adapter validates where the video sits, reads
 * its file, and passes pi-ai an `onPayload` hook that writes the content of
 * that message again in the request body pi-ai built, in block order, with the
 * video in it.
 *
 * In a request of any other purpose nothing here runs: a `video` block is not
 * sent, as a `file` block is not, and it is neither validated nor read.
 *
 * Everything here is a pure function of its arguments; `PiAiAdapter.stream`
 * owns the purpose check, the gates that need the route, the attachment read,
 * and the hook.
 *
 * @module @neo/llm-pi-ai/video-payload
 */

import { contentHasVideo, LlmError, sanitizeText } from '@neo/llm'
import type { Message } from '@neo/llm'
import type { FileAttachmentRef } from '@neo/attachment'

/** A text content part of a chat-completions user message. */
interface TextPart {
  type: 'text'
  text: string
}

/** The content part a llama.cpp server reads a video from: the whole file, base64-encoded. */
interface VideoPart {
  type: 'input_video'
  input_video: { data: string }
}

/** One content part of the user message that carries the video. */
export type VideoMessagePart = TextPart | VideoPart

/** One request's video and the text of its message, as {@link videoWatchRequest} validated them. */
export interface VideoRequest {
  /** Durable reference to the video file. */
  readonly attachment: FileAttachmentRef
  /** The non-empty text of the message's blocks before the video, in block order. */
  readonly before: readonly string[]
  /** The non-empty text of the message's blocks after the video, in block order. */
  readonly after: readonly string[]
}

/** A video the request carries where this adapter cannot send it. */
function rejected(detail: string): LlmError {
  return new LlmError(`pi-ai video input ${detail}`, 'UNSUPPORTED_CONTENT')
}

/**
 * Text as it leaves for the provider. An unpaired surrogate must not leave:
 * providers reject the JSON it produces. pi-ai removes one from the text it
 * serializes. These parts replace what pi-ai serialized, so they are made
 * well-formed here, by `toWellFormed()`, which replaces one with U+FFFD. The
 * two results differ: `"a\uD800b"` is sent as `ab` in a request without a
 * video and as `a\uFFFDb` in the video's message.
 */
function outgoingText(text: string): string {
  return sanitizeText(text).toWellFormed()
}

/**
 * Validate the messages of a `video-watch` request and return its video. The
 * request must carry one, in one position: a top-level block of the last user
 * message, the only video of the request, in a message whose other blocks are
 * all text and include some non-empty text. {@link withVideoParts} depends on
 * that position: it rewrites the last user message of the request body, which
 * is this message only when nothing sent with the user role follows it.
 *
 * A request of any other purpose is never passed here; its `video` blocks are
 * left out of the request unread.
 * @param messages - the request's messages, in order.
 * @returns the video and the text of its message.
 * @throws LlmError `UNSUPPORTED_CONTENT` when the request carries no video, or
 *   carries one anywhere else; the message says which.
 */
export function videoWatchRequest(messages: readonly Message[]): VideoRequest {
  const carrierIndex = messages.findLastIndex(message => message.role === 'user')
  for (const [index, message] of messages.entries()) {
    if (index !== carrierIndex && contentHasVideo(message.content)) {
      throw rejected('must be in the last user message of the request;'
        + ` message ${index + 1} of ${messages.length} (${message.role}) carries one`)
    }
  }
  const carrier = messages[carrierIndex]
  // The caller asked about a video and sent none. Answering would be an
  // answer about nothing, so the request is refused.
  if (carrier === undefined || !contentHasVideo(carrier.content)) {
    throw new LlmError('pi-ai video-watch request carries no video', 'UNSUPPORTED_CONTENT')
  }

  const before: string[] = []
  const after: string[] = []
  const videos: FileAttachmentRef[] = []
  let otherBlock: string | undefined
  let nested = false
  for (const block of carrier.content) {
    if (block.type === 'video') {
      videos.push(block.attachment)
    } else if (block.type === 'text') {
      const text = outgoingText(block.text)
      if (text.length > 0) (videos.length === 0 ? before : after).push(text)
    } else {
      nested ||= block.type === 'tool-result' && contentHasVideo(block.content)
      otherBlock ??= block.type
    }
  }
  const [attachment] = videos
  // The message holds a video, so one that is not a top-level block is inside a tool result.
  if (attachment === undefined || nested) {
    throw rejected('must be a top-level block of the last user message; a tool result in it carries one')
  }
  if (videos.length > 1) {
    throw rejected(`is limited to one video a request; the last user message carries ${videos.length}`)
  }
  if (otherBlock !== undefined) {
    throw rejected(`is sent beside text only; its message also carries a "${otherBlock}" block`)
  }
  if (before.length + after.length === 0) {
    throw rejected('needs text beside it; its message carries no text')
  }
  // The adapter sends an in-history system message with the user role, so one
  // after this message would be the last user message of the request body.
  if (messages.slice(carrierIndex + 1).some(message => message.role === 'system')) {
    throw rejected('must be in the last message sent with the user role; a system message follows it,'
      + ' and an in-history system message is sent with that role')
  }
  return { attachment, before, after }
}

/**
 * Build the content parts of the video's message.
 * @param request - the validated video and its message's text.
 * @param data - the bytes of the video file.
 * @returns the parts in block order: each text as `text`, the file as one base64 `input_video`.
 */
export function videoMessageParts(request: VideoRequest, data: Uint8Array): VideoMessagePart[] {
  const text = (value: string): TextPart => ({ type: 'text', text: value })
  return [
    ...request.before.map(text),
    {
      type: 'input_video',
      // A view over the same memory: copying a video to encode it would hold it twice.
      input_video: { data: Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64') },
    },
    ...request.after.map(text),
  ]
}

/** Whether a value is an object whose fields can be read. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** A request body the video cannot be written into. */
function unplaced(detail: string): LlmError {
  return new LlmError(
    `pi-ai video input could not be placed: the request body ${detail}; the request was not sent`,
    'UNSUPPORTED_CONTENT',
  )
}

/**
 * Write the video's message into a chat-completions request body: the content
 * of the last message with `role: 'user'` becomes `parts`. This is the body of
 * pi-ai's `onPayload` hook. It knows the body of that one protocol, which is
 * why the route catalog admits video on no other.
 *
 * A body the video cannot be written into throws, and never returns
 * `undefined` or the body as built. From inside the hook a throw is the only
 * outcome that stops the request: pi-ai sends an `undefined` result's original
 * body, which holds the message's text without its video, and the model would
 * answer about a video it never received. pi-ai reports the throw as an error
 * event that keeps the message and loses the code, so a caller that needs the
 * code keeps the thrown error and raises it itself.
 * @param payload - the request body pi-ai built; neither it nor anything it holds is mutated.
 * @param parts - the content parts of the video's message, in block order.
 * @returns a new body whose other fields and messages are the ones pi-ai built.
 * @throws LlmError `UNSUPPORTED_CONTENT` when the body has no `messages` array or no user message in it.
 */
export function withVideoParts(payload: unknown, parts: readonly VideoMessagePart[]): Record<string, unknown> {
  if (!isRecord(payload) || !Array.isArray(payload.messages)) throw unplaced('has no messages array')
  const messages: readonly unknown[] = payload.messages
  const index = messages.findLastIndex(message => isRecord(message) && message.role === 'user')
  const target = messages[index]
  if (!isRecord(target)) throw unplaced('has no user message')
  return { ...payload, messages: messages.with(index, { ...target, content: [...parts] }) }
}
