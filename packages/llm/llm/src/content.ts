/** Content-block structure helpers. @module @neo/llm/content */

import type { ContentBlock, ContentBlockType } from './types.ts'

/** The one recursive walk over nested tool-result content that the helpers below share. */
function contentHas(content: readonly ContentBlock[], type: ContentBlockType): boolean {
  return content.some(block => block.type === type
    || (block.type === 'tool-result' && contentHas(block.content, type)))
}

/**
 * True when typed model content contains an image block, walking nested
 * tool-result content. This is the one recursive image walk shared by every
 * image policy (capability gating, text-only serialization, compaction
 * survey), so a consumer cannot silently diverge on nesting depth.
 * @param content - typed model content blocks.
 * @returns whether any nested block is an image.
 */
export function contentHasImage(content: readonly ContentBlock[]): boolean {
  return contentHas(content, 'image')
}

/**
 * True when typed model content contains a video block, walking nested
 * tool-result content the way {@link contentHasImage} does. An adapter uses it
 * on a `video-watch` request, to find a video in any position, including the
 * ones it rejects.
 * @param content - typed model content blocks.
 * @returns whether any nested block is a video.
 */
export function contentHasVideo(content: readonly ContentBlock[]): boolean {
  return contentHas(content, 'video')
}
