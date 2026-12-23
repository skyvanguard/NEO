/**
 * The messages between `web_fetch` and its extraction worker. Types only: the worker's source
 * closure imports nothing from the workspace, so both sides of the thread boundary share this file.
 * One task goes in as the worker's `workerData`, and one reply comes back.
 * @module @neo/tool-web/protocol
 */

/** A request to turn one HTML page into markdown. */
export type PageTask =
  | {
    /** Extract the page's main content, falling back to the whole page when that yields next to nothing. */
    readonly kind: 'article'
    /** The decoded HTML body. */
    readonly html: string
    /** The page's final URL: it resolves relative links and selects site-specific extraction. */
    readonly url: string
    /** The most characters of markdown to reply with. */
    readonly maxChars: number
  }
  | {
    /** Convert the whole page, with no main-content selection. */
    readonly kind: 'page'
    /** The decoded HTML body. */
    readonly html: string
    /** The most characters of markdown to reply with. */
    readonly maxChars: number
  }

/** A request to read the text of one PDF. */
export interface PdfTask {
  /** Extract the text of a PDF, page by page. */
  readonly kind: 'pdf'
  /** The file's bytes, whole. */
  readonly data: Uint8Array
  /** The most pages to read. */
  readonly maxPages: number
  /** Milliseconds after which the worker starts no further page and replies with those it has read. */
  readonly softBudgetMs: number
  /** The most characters of text to reply with. */
  readonly maxChars: number
}

/** What the worker is asked to turn into text. */
export type ExtractionTask = PageTask | PdfTask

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
 * The worker's answer to a {@link PageTask}. `markdown` is absent when the page cannot be converted,
 * in which case the host passes the HTML on as received instead of copying it back across the
 * thread boundary.
 */
export interface ExtractionReply extends PageMetadata {
  /** The page as markdown. */
  readonly markdown?: string
  /** Present when `markdown` is only the beginning: the conversion was longer than the task's `maxChars`. */
  readonly cut?: true
}

/** The worker's answer to a {@link PdfTask}: the text it read, or why the file could not be read. */
export type PdfReply =
  | {
    /** The text of the pages read, each under a `[Page n of N]` line; empty when none of them has any text. */
    readonly text: string
    /** Pages in the document. */
    readonly pages: number
    /** Pages read, from the first; fewer than `pages` when the page limit, the time budget or a damaged page ended the reading. */
    readonly pagesRead: number
    /** Present when `text` is only the beginning: the pages read held more than the task's `maxChars`. */
    readonly cut?: true
    /** The document's title, when its information dictionary states one. */
    readonly title?: string
    /** The document's author, when its information dictionary states one. */
    readonly author?: string
  }
  | {
    /** What is wrong with the file, as the rest of a sentence: `it is password-protected`. */
    readonly unreadable: string
  }

/** The reply a task is answered with. */
export type ReplyTo<Task extends ExtractionTask> = Task extends PdfTask ? PdfReply : ExtractionReply
