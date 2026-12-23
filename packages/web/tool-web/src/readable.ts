/**
 * What counts as a page with readable text. The same floor is applied to two counts: the words the
 * extraction library reports for the main content, below which the extraction is treated as having
 * found next to nothing (extract.ts), and the words of a document's whole converted text, counted
 * here, below which a second reading may do better (fallback.ts). Both counts take a character of
 * a script written without spaces as one word.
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
 * The characters of scripts written without spaces between words: kana, CJK ideographs and Hangul
 * syllables, the ranges the extraction library counts one by one. Written for a character class.
 */
const UNSPACED = String.raw`\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff`

/** One word: a single character of {@link UNSPACED}, or a run of other characters between white space. */
const WORD = new RegExp(String.raw`[${UNSPACED}]|[^\s${UNSPACED}]+`, 'g')

/**
 * Whether a text holds at least {@link MIN_READABLE_WORDS} words. The scan stops at the word that
 * settles it, so a long text costs no more than a short one.
 *
 * @param text - the text to measure.
 * @returns true once the text is known to reach the floor.
 */
export function hasReadableText(text: string): boolean {
  const word = new RegExp(WORD)
  let words = 0
  while (words < MIN_READABLE_WORDS && word.test(text)) words += 1
  return words === MIN_READABLE_WORDS
}
