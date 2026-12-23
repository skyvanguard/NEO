/**
 * Bounding of the strings a document says about itself. A page or a PDF writes its own title and
 * author, so each one is cut down to one short line before it leaves the extraction worker.
 * Erasable-only TypeScript: part of the worker's source closure.
 * @module @neo/tool-web/metadata
 */

/** Cap on each metadata string. The document writes them, so an unbounded one could fill a result. */
const MAX_METADATA_CHARS = 300

/**
 * One metadata string on one line, bounded.
 *
 * @param value - the string as the document states it; empty when it states none.
 * @returns the bounded line, or `undefined` when the document left it blank.
 */
export function metadataField(value: string): string | undefined {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length === 0 ? undefined : text.slice(0, MAX_METADATA_CHARS)
}
