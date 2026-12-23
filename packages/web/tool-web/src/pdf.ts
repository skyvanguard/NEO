/**
 * Text of a PDF, page by page. A pure function with no thread or host dependency, so the unit
 * suite runs it in-process while production runs it in the extraction worker (see worker.ts).
 * Erasable-only TypeScript with relative `.ts` imports: the unbuilt worker loads this file through
 * Node's type stripping.
 *
 * The parser is PDF.js, through unpdf's serverless build. It is given the file's bytes and nothing
 * else: no URL to fetch, and no font, character-map or decoder directory to read, so it opens no
 * connection and no file. PDF.js is loaded on the first PDF, not when this module is imported.
 * @module @neo/tool-web/pdf
 */

import { getDocumentProxy } from 'unpdf'
import { metadataField } from './bounds.ts'
import type { PdfReply } from './protocol.ts'

/** Cap on the parser's own description of what is wrong with a file. */
const MAX_REASON_CHARS = 200

/** The fields of a PDF.js text item read here. Marked-content items, which lack them, are only returned on request. */
interface PdfTextItem {
  readonly str: string
  readonly hasEOL: boolean
}

/** The document-information entries read here; PDF.js omits an entry the file lacks. */
interface PdfInfo {
  readonly Title?: string
  readonly Author?: string
}

/**
 * Why a file could not be read, from the exception PDF.js threw. Its name says what is wrong
 * (`PasswordException: No password given`, `InvalidPDFException: Invalid PDF structure.`).
 */
function unreadable(error: unknown): PdfReply {
  const detail = String(error).replace(/\s+/g, ' ').slice(0, MAX_REASON_CHARS).toWellFormed()
  return { unreadable: detail.startsWith('PasswordException') ? 'it is password-protected' : `it is not a readable PDF (${detail})` }
}

/**
 * Extract the text of a PDF, each page under a `[Page n of N]` line.
 *
 * Reading stops at `maxPages`, and after the first page it also stops once `softBudgetMs` has
 * passed: the caller then gets the pages read so far instead of losing them all to its own
 * deadline. It stops as well at a page PDF.js cannot read, with the pages before it; when that
 * is the first page, the file is unreadable. `text` is empty when no page read has any text,
 * which is how a scanned document (page images with no text layer) shows up.
 *
 * @param data - the file's bytes. PDF.js takes ownership of the buffer.
 * @param maxPages - the most pages to read.
 * @param softBudgetMs - milliseconds after which no further page is started.
 * @returns the text and page counts, or why the file could not be read.
 */
export async function extractPdf(data: Uint8Array, maxPages: number, softBudgetMs: number): Promise<PdfReply> {
  const started = performance.now()
  try {
    // verbosity 0: a damaged file makes PDF.js warn on the console once per problem.
    const pdf = await getDocumentProxy(data, { verbosity: 0 })
    try {
      const info = (await pdf.getMetadata()).info as PdfInfo
      const pages = pdf.numPages
      const limit = Math.min(pages, maxPages)
      const parts: string[] = []
      let hasText = false
      let pagesRead = 0
      while (pagesRead < limit && (pagesRead === 0 || performance.now() - started < softBudgetMs)) {
        let text: string
        try {
          const page = await pdf.getPage(pagesRead + 1)
          const items = (await page.getTextContent()).items as readonly PdfTextItem[]
          text = items.map(item => item.hasEOL ? `${item.str}\n` : item.str).join('').trim()
          page.cleanup()
        } catch (error: unknown) {
          // A damaged page ends the reading. The pages before it are still the document's text.
          if (pagesRead === 0) throw error
          break
        }
        pagesRead += 1
        hasText ||= text.length > 0
        parts.push(`[Page ${pagesRead} of ${pages}]\n\n${text}`.trimEnd())
      }
      const title = metadataField(info.Title ?? '')
      const author = metadataField(info.Author ?? '')
      return {
        text: hasText ? parts.join('\n\n') : '',
        pages,
        pagesRead,
        ...title !== undefined ? { title } : {},
        ...author !== undefined ? { author } : {},
      }
    } finally {
      await pdf.loadingTask.destroy()
    }
  } catch (error: unknown) {
    return unreadable(error)
  }
}
