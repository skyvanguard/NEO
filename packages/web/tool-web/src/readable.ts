/**
 * What counts as a page with readable text. One number decides two things: below it the
 * main-content extraction is treated as having found next to nothing (extract.ts), and a page whose
 * whole text stays below it is one a second reading may do better on (fallback.ts).
 * Erasable-only TypeScript: part of the worker's source closure.
 * @module @neo/tool-web/readable
 */

/**
 * Words below which a text is treated as next to nothing. An error page, a login wall, an
 * anti-bot challenge or a page built by JavaScript extracts to a handful of words; the shortest
 * real article is well above this.
 */
export const MIN_READABLE_WORDS = 40

/**
 * Whether a text holds at least {@link MIN_READABLE_WORDS} words, counted as runs of characters
 * between white space. The scan stops at the word that settles it, so a long text costs no more
 * than a short one.
 *
 * @param text - the text to measure.
 * @returns true once the text is known to reach the floor.
 */
export function hasReadableText(text: string): boolean {
  const word = /\S+/g
  let words = 0
  while (words < MIN_READABLE_WORDS && word.test(text)) words += 1
  return words === MIN_READABLE_WORDS
}
