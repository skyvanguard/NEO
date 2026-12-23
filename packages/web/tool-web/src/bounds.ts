/**
 * Bounding of what leaves the extraction worker. A document writes its own title and author, so
 * each is cut down to one short line; and the text made from it is held to the length the host
 * asked for, because a small page can be built to convert into a very long one.
 * Erasable-only TypeScript: part of the worker's source closure.
 * @module @neo/tool-web/bounds
 */

import type { ExtractionReply, PdfReply } from './protocol.ts'

/** Cap on each metadata string. The document writes them, so an unbounded one could fill a result. */
const MAX_METADATA_CHARS = 300

/**
 * One metadata string on one line, bounded. Control characters count as white space: a title
 * cannot carry a line break, a NUL or any other of them into the result.
 *
 * @param value - the string as the document states it; empty when it states none.
 * @returns the bounded line, or `undefined` when the document left it blank.
 */
export function metadataField(value: string): string | undefined {
  const text = value.replace(/[\s\p{Cc}]+/gu, ' ').trim()
  // `toWellFormed`: the cut can fall between the two halves of a character outside the basic plane.
  return text.length === 0 ? undefined : text.slice(0, MAX_METADATA_CHARS).toWellFormed()
}

/**
 * Hold a page's markdown to `maxChars` characters.
 *
 * @param reply - the extraction's reply.
 * @param maxChars - the most characters of markdown to keep.
 * @returns the reply unchanged when it fits; otherwise its markdown cut at `maxChars`, marked `cut`.
 */
export function boundedPage(reply: ExtractionReply, maxChars: number): ExtractionReply {
  if (reply.markdown === undefined || reply.markdown.length <= maxChars) return reply
  return { ...reply, markdown: reply.markdown.slice(0, maxChars).toWellFormed(), cut: true }
}

/**
 * Hold a PDF's text to `maxChars` characters.
 *
 * @param reply - the reading's reply.
 * @param maxChars - the most characters of text to keep.
 * @returns the reply unchanged when it fits or has no text; otherwise its text cut at `maxChars`, marked `cut`.
 */
export function boundedPdf(reply: PdfReply, maxChars: number): PdfReply {
  if ('unreadable' in reply || reply.text.length <= maxChars) return reply
  return { ...reply, text: reply.text.slice(0, maxChars).toWellFormed(), cut: true }
}
