/**
 * Turns one fetched HTML page into markdown: its main content when Defuddle can find one, the
 * whole page otherwise. Pure functions with no thread or host dependency, so the unit suite runs
 * them in-process while production runs them in the extraction worker (see worker.ts).
 * Erasable-only TypeScript with relative `.ts` imports: the unbuilt worker loads this file
 * through Node's type stripping.
 * @module @neo/tool-web/extract
 */

import { Defuddle } from 'defuddle/node'
import { parseHTML } from 'linkedom'
import { exceedsConversionDepth, pageToMarkdown } from './html-markdown.ts'
import type { ExtractionReply, PageMetadata } from './protocol.ts'

/**
 * Below this many words the main-content extraction is treated as having found next to nothing,
 * and the whole-page conversion is tried against it. An error page, a login wall or a page built
 * by JavaScript extracts to a handful of words; the shortest real article is well above this.
 */
const MIN_ARTICLE_WORDS = 40

/** Cap on each metadata string. The page writes them, so an unbounded one could fill a result. */
const MAX_METADATA_CHARS = 300

/**
 * The fetch handed to Defuddle. Extraction reads the bytes already fetched and nothing else; with
 * `useAsync: false` Defuddle never calls it, and this makes any call that slips through fail.
 */
function refuseNetwork(): Promise<never> {
  return Promise.reject(new Error('page extraction makes no network request'))
}

/**
 * One metadata string on one line, bounded, or `undefined` when the page left it blank (Defuddle
 * reports an unknown field as an empty string).
 */
function metadataField(value: string): string | undefined {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length === 0 ? undefined : text.slice(0, MAX_METADATA_CHARS)
}

/** What the main-content extraction found. */
interface MainContent {
  readonly markdown: string
  readonly words: number
  readonly metadata: PageMetadata
}

/**
 * Run Defuddle over a linkedom document.
 *
 * `useAsync: false` is what keeps this offline. Defuddle's Node entry calls `parseAsync()`, which
 * by default lets five site extractors (YouTube, X, Reddit, Bilibili, the C2 wiki) request a
 * third-party API for a transcript or a thread; with the flag off it runs only the synchronous
 * parse, whose extractors read the document they were given.
 *
 * @returns the extraction, or `undefined` when linkedom or Defuddle throws on the markup. Defuddle
 *   catches most of its own failures and reports them as an empty extraction instead.
 */
async function mainContent(html: string, url: string): Promise<MainContent | undefined> {
  try {
    const { document } = parseHTML(html)
    const parsed = await Defuddle(document, url, {
      markdown: true,
      useAsync: false,
      fetch: refuseNetwork,
    })
    const title = metadataField(parsed.title)
    const author = metadataField(parsed.author)
    const published = metadataField(parsed.published)
    // Defuddle fills a site the page does not name with the URL's host, which the result already shows.
    const site = parsed.site === parsed.domain ? undefined : metadataField(parsed.site)
    return {
      markdown: parsed.content,
      words: parsed.wordCount,
      metadata: {
        ...title !== undefined ? { title } : {},
        ...author !== undefined ? { author } : {},
        ...published !== undefined ? { published } : {},
        ...site !== undefined ? { site } : {},
      },
    }
  } catch {
    return undefined
  }
}

/**
 * Extract a page's main content as markdown, never doing worse than the whole-page conversion:
 * when Defuddle throws or finds fewer than {@link MIN_ARTICLE_WORDS} words, the whole page is
 * converted and the longer of the two texts wins.
 *
 * @param html - the decoded HTML body.
 * @param url - the page's final URL.
 * @returns the markdown and the page's metadata; no `markdown` when the page nests too deeply
 *   to convert or both converters reject it.
 */
export async function extractArticle(html: string, url: string): Promise<ExtractionReply> {
  if (exceedsConversionDepth(html)) return {}
  const article = await mainContent(html, url)
  if (article !== undefined && article.words >= MIN_ARTICLE_WORDS) {
    return { ...article.metadata, wordCount: article.words, markdown: article.markdown }
  }
  const page = pageToMarkdown(html)
  if (article === undefined) return page === undefined ? {} : { markdown: page }
  if (page === undefined || page.length <= article.markdown.length) {
    return { ...article.metadata, ...article.words > 0 ? { wordCount: article.words } : {}, markdown: article.markdown }
  }
  return { ...article.metadata, markdown: page }
}

/**
 * Convert a whole page to markdown with no main-content selection: the conversion `web_fetch` did
 * before it extracted main content, kept as the fallback when that extraction runs out of time.
 *
 * @param html - the decoded HTML body.
 * @returns the markdown; no `markdown` when the page nests too deeply or turndown rejects it.
 */
export function extractPage(html: string): ExtractionReply {
  if (exceedsConversionDepth(html)) return {}
  const markdown = pageToMarkdown(html)
  return markdown === undefined ? {} : { markdown }
}
