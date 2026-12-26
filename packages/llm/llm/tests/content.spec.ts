import { describe, expect, it } from 'vitest'
import { AttachmentId } from '@neo/attachment'
import type { FileAttachmentRef, ImageAttachmentRef } from '@neo/attachment'
import { CallId } from '../src/brand.ts'
import { contentHasImage, contentHasVideo } from '../src/content.ts'
import type { ContentBlock } from '../src/types.ts'

const ATTACHMENT_ID = AttachmentId(`sha256:${'a'.repeat(64)}`)
const IMAGE: ImageAttachmentRef = { attachmentId: ATTACHMENT_ID, mediaType: 'image/png', bytes: 1, width: 1, height: 1 }
const VIDEO: FileAttachmentRef = { attachmentId: ATTACHMENT_ID, mediaType: 'video/x-matroska', bytes: 1 }

const text: ContentBlock = { type: 'text', text: 'what happens here?' }
const image: ContentBlock = { type: 'image', attachment: IMAGE }
const video: ContentBlock = { type: 'video', attachment: VIDEO }

/** Wrap blocks in a tool result, the one block that nests content. */
const toolResult = (content: ContentBlock[]): ContentBlock =>
  ({ type: 'tool-result', toolCallId: CallId('call-1'), content })

describe('content block walks', () => {
  it('finds a video at the top level and inside nested tool results', () => {
    expect(contentHasVideo([text, video])).toBe(true)
    expect(contentHasVideo([toolResult([toolResult([video])])])).toBe(true)
  })

  it('finds an image at the top level and inside nested tool results', () => {
    expect(contentHasImage([text, image])).toBe(true)
    expect(contentHasImage([toolResult([toolResult([image])])])).toBe(true)
  })

  it('tells the two media apart', () => {
    // A file reference backs both a video and a download card, so the walk
    // must go by the block's own tag and never by what it references.
    expect(contentHasVideo([text, image, { type: 'file', attachment: VIDEO }])).toBe(false)
    expect(contentHasImage([text, video, toolResult([video])])).toBe(false)
  })

  it('finds nothing in empty content', () => {
    expect(contentHasVideo([])).toBe(false)
    expect(contentHasImage([toolResult([])])).toBe(false)
  })
})
