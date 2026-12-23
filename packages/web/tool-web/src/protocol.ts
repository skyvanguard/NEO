/**
 * The messages between `web_fetch` and its extraction worker. Types only: the worker's source
 * closure imports nothing from the workspace, so both sides of the thread boundary share this file.
 * @module @neo/tool-web/protocol
 */

/** What the worker is asked to turn into text. */
export type ExtractionTask =
  | {
    /** Extract the page's main content, falling back to the whole page when that yields next to nothing. */
    readonly kind: 'article'
    /** The decoded HTML body. */
    readonly html: string
    /** The page's final URL: it resolves relative links and selects site-specific extraction. */
    readonly url: string
  }
  | {
    /** Convert the whole page, with no main-content selection. */
    readonly kind: 'page'
    /** The decoded HTML body. */
    readonly html: string
  }

/** What a page says about itself. A field is absent when the page does not state it. */
export interface PageMetadata {
  /** The page's title. */
  readonly title?: string
  /** The author or authors, as the page names them. */
  readonly author?: string
  /** The publication date, as the page states it (usually ISO 8601). */
  readonly published?: string
  /** The name of the site. */
  readonly site?: string
  /** Number of words in the extracted main content. */
  readonly wordCount?: number
}

/**
 * The worker's answer. `markdown` is absent when the page cannot be converted, in which case the
 * host passes the HTML on as received instead of copying it back across the thread boundary.
 */
export interface ExtractionReply extends PageMetadata {
  /** The page as markdown. */
  readonly markdown?: string
}
