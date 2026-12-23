/**
 * The model-facing `web_fetch` tool. This module owns its schema, validation, slicing, and
 * presentation; `ctx.web` owns retrieval and document.ts owns turning a body into text. A call
 * returns one part of the page's text, and its result says where the next part starts. A page
 * whose HTML holds next to no readable text is read once more through the seam's fallback fetch
 * provider when the deployment names one (fallback.ts).
 *
 * Timeout is deployment policy, not a model argument: config becomes `ToolDefinition.timeoutMs`,
 * timeout policy enforces it, and this tool forwards the resulting signal. A provider timeout
 * remains a backstop for direct service callers.
 */

import type { Context } from '@neo/cordis'
import { defineTool } from '@neo/tools'
import type { GenericCallView, JsonValue, ToolResult, WebFetchResultView } from '@neo/tools'
import type {} from '@neo/system-prompt'
import { DocumentCache, documentFromFetch } from './document.ts'
import type { DocumentLimits, WebDocument, WebDocumentKind, WebFetchFormat } from './document.ts'
import { secondReading } from './fallback.ts'
import type { SecondReadingHost } from './fallback.ts'

/**
 * Characters returned when the model names no `max_chars`. With {@link DEFAULT_PART_BYTES} it
 * keeps a default result under the 50,000-byte threshold at which `@neo/spill-policy` moves a
 * result out of the conversation and into a file.
 */
export const WEB_FETCH_DEFAULT_CHARS = 30_000

/** The most characters one call returns, whatever `max_chars` asks for. */
export const WEB_FETCH_MAX_CHARS = 100_000

/**
 * UTF-8 size a default part stays within. 30,000 characters of Latin text are about 30,000 bytes,
 * but the same count of Chinese or Japanese text is 90,000: the default is bounded in bytes as
 * well, so it stays inline in every script. An explicit `max_chars` is honored in characters.
 * The 7,000 bytes left under the threshold hold the rest of the result: a URL of 2,048 characters
 * as returned, four metadata fields of 300 characters at three bytes each, and the notes. A URL
 * written with many non-ASCII characters comes back percent-encoded and longer than that, and its
 * default result can pass the threshold.
 */
const DEFAULT_PART_BYTES = 43_000

/** The schema-validated `web_fetch` arguments, as the model sends them. */
export interface WebFetchArgs {
  /** The HTTP(S) URL to fetch. */
  url: string
  /** Character offset the returned part starts at. */
  start?: number
  /** Most characters to return. */
  max_chars?: number
  /** `markdown` for the page's main content, `raw` for an HTML page as received. Other bodies read the same in both. */
  format?: WebFetchFormat
}

/** The validated request: {@link WebFetchArgs} with its defaults applied. */
export interface WebFetchInput {
  /** The HTTP(S) URL to fetch. */
  url: string
  /** Character offset the returned part starts at. */
  start: number
  /** Most characters to return; absent means the default part size. */
  maxChars?: number
  /** How an HTML body is returned. */
  format: WebFetchFormat
}

/**
 * Validate value constraints the schema DSL can't express and apply the defaults: a non-blank
 * `url`, a `start` of 0 or more, and a `max_chars` from 1 to {@link WEB_FETCH_MAX_CHARS}. Throws
 * a plain `Error` otherwise. The schema has already checked that `start` and `max_chars` are
 * integers and `format` one of its two values. No timeout parameter — the tool-call budget is
 * deployment policy declared via `fetchTimeoutMs` config and enforced by
 * `@neo/tool-call-timeout-policy`, not a model argument.
 *
 * @param args - the schema-validated `web_fetch` arguments.
 * @returns the request with `start` and `format` defaulted.
 */
export function parseFetchArgs(args: WebFetchArgs): WebFetchInput {
  if (args.url.trim().length === 0) throw new Error('url must be a non-empty string')
  const start = args.start ?? 0
  if (start < 0) throw new Error('start must be 0 or greater')
  if (args.max_chars !== undefined && (args.max_chars < 1 || args.max_chars > WEB_FETCH_MAX_CHARS)) {
    throw new Error(`max_chars must be between 1 and ${WEB_FETCH_MAX_CHARS}`)
  }
  return {
    url: args.url,
    start,
    ...args.max_chars !== undefined ? { maxChars: args.max_chars } : {},
    format: args.format ?? 'markdown',
  }
}

/**
 * The canonical `web_fetch` value: what a program receives from `tools.web_fetch(...)`, and the
 * only input of the text a direct call shows. One part of the document's text plus where it sits
 * in the whole, so a caller continues by passing `next` as `start` with no arithmetic.
 */
export interface WebFetchOutput {
  /** The final URL after allowed redirects. */
  url: string
  /** HTTP status code of the fetched response. A non-2xx status is a result, not an error. */
  statusCode: number
  /** What `content` is: markdown converted from HTML, HTML as received, text as received, or the text of a PDF. */
  kind: WebDocumentKind
  /** The page's title, when it states one. */
  title?: string
  /** The author, when the page names one. */
  author?: string
  /** The publication date as the page states it, when it does. */
  published?: string
  /** The site's name, when the page states one. */
  site?: string
  /** Words in the page's main content, when it was extracted. */
  wordCount?: number
  /** Pages in the document, for a PDF. */
  pages?: number
  /** This part of the text. */
  content: string
  /** Character offset of `content` in the whole text. */
  start: number
  /** Length of the whole text in characters. */
  totalChars: number
  /** The `start` that returns the next part; absent when `content` reaches the end. */
  next?: number
  /**
   * True when the whole text is itself incomplete: the download was cut at the size cap, the
   * extracted text was cut at its length cap, or a PDF was not read to its last page.
   */
  truncated: boolean
}

const HIGH_SURROGATE_FIRST = 0xD800
const HIGH_SURROGATE_LAST = 0xDBFF
const LOW_SURROGATE_FIRST = 0xDC00
const LOW_SURROGATE_LAST = 0xDFFF

function isHighSurrogate(text: string, index: number): boolean {
  const unit = text.charCodeAt(index)
  return unit >= HIGH_SURROGATE_FIRST && unit <= HIGH_SURROGATE_LAST
}

function isLowSurrogate(text: string, index: number): boolean {
  const unit = text.charCodeAt(index)
  return unit >= LOW_SURROGATE_FIRST && unit <= LOW_SURROGATE_LAST
}

/**
 * The end of the part that starts at `start`: at most `maxChars` characters, or the default part
 * size bounded in UTF-8 bytes too, and never between the two halves of a surrogate pair.
 */
function partEnd(text: string, start: number, maxChars: number | undefined): number {
  let end = Math.min(text.length, start + (maxChars ?? WEB_FETCH_DEFAULT_CHARS))
  if (maxChars === undefined) {
    // Each pass scales the part by how far over the byte budget it is; a part of 14,333
    // characters cannot exceed 43,000 bytes, so this ends after a few passes.
    const partBytes = (): number => Buffer.byteLength(text.slice(start, end))
    for (let bytes = partBytes(); bytes > DEFAULT_PART_BYTES; bytes = partBytes()) {
      end = start + Math.floor((end - start) * DEFAULT_PART_BYTES / bytes)
    }
  }
  if (end < text.length && isHighSurrogate(text, end - 1)) {
    // Keep the pair whole: leave it for the next part, unless it is all this part would hold.
    return end - start > 1 ? end - 1 : end + 1
  }
  return end
}

/**
 * Cut the requested part out of a document.
 *
 * @param document - the full-text document.
 * @param start - character offset to start at; moved past a low surrogate that would open the
 *   part with half a character.
 * @param maxChars - most characters to return; absent means the default part size.
 * @returns the canonical `web_fetch` value for that part.
 * @throws Error when `start` is past the end of the text.
 */
export function partOfDocument(document: WebDocument, start: number, maxChars?: number): WebFetchOutput {
  const { text, kind, url, statusCode, truncated, ...metadata } = document
  if (start > 0 && start >= text.length) {
    throw new Error(`start ${start} is past the end of the text (${text.length} characters)`)
  }
  const from = isLowSurrogate(text, start) && isHighSurrogate(text, start - 1) ? start + 1 : start
  const end = partEnd(text, from, maxChars)
  return {
    url,
    statusCode,
    kind,
    ...metadata,
    content: text.slice(from, end),
    start: from,
    totalChars: text.length,
    ...end < text.length ? { next: end } : {},
    truncated,
  }
}

/** The metadata lines under the header: the title on its own line, the rest on one. */
function metadataLines(value: WebFetchOutput): string {
  const details = [
    value.author !== undefined ? `Author: ${value.author}` : undefined,
    value.published !== undefined ? `Published: ${value.published}` : undefined,
    value.site !== undefined ? `Site: ${value.site}` : undefined,
    value.wordCount !== undefined ? `Words: ${value.wordCount}` : undefined,
    value.pages !== undefined ? `Pages: ${value.pages}` : undefined,
  ].filter(detail => detail !== undefined)
  return `${value.title !== undefined ? `Title: ${value.title}\n` : ''}${details.length > 0 ? `${details.join(' · ')}\n` : ''}`
}

/**
 * What a reader needs to know after the content, each as an instruction it can follow as written:
 * where the next part starts, that the text ended, that the page had no text, that the page was
 * cut at a size limit or the text is only part of a PDF's. Empty for a short page returned whole.
 */
function closingNotes(value: WebFetchOutput, format: WebFetchFormat): string {
  const end = value.start + value.content.length
  const notes: string[] = []
  if (value.kind === 'html' && format === 'markdown') {
    notes.push('(This page could not be converted to markdown; the text above is its HTML as received.)')
  }
  if (value.totalChars === 0) {
    notes.push(value.kind === 'markdown'
      ? '(No readable text was found in this page; it may be built by JavaScript. Call web_fetch again with format="raw" for its HTML as received.)'
      : '(The response body is empty.)')
  } else if (value.next !== undefined) {
    notes.push(`(Characters ${value.start}-${end} of ${value.totalChars}. More follows: call web_fetch again with the same url and start=${value.next}.)`)
  } else if (value.start > 0) {
    notes.push(`(Characters ${value.start}-${end} of ${value.totalChars}. This is the end of the text.)`)
  }
  if (value.truncated) {
    notes.push(value.kind === 'pdf'
      ? '(Only part of the text of this PDF is returned, so it ends before the document does.)'
      : '(This page was cut at a size limit, so the text ends before the page does.)')
  }
  return notes.length > 0 ? `\n\n${notes.join('\n')}` : ''
}

/**
 * Format a `web_fetch` value as the text a direct call shows the model: a status header, the
 * page's metadata, the part's content, and the notes that say how to go on. Built from the
 * canonical value alone, so a direct call and a program read the same thing.
 *
 * @param value - the canonical `web_fetch` value.
 * @param format - the format the call asked for; it decides whether raw HTML needs explaining.
 * @returns the complete model-facing text.
 */
export function formatFetchOutput(value: WebFetchOutput, format: WebFetchFormat = 'markdown'): string {
  return `Fetched ${value.url} (HTTP ${value.statusCode})\n${metadataLines(value)}\n${value.content}${closingNotes(value, format)}`
}

/**
 * Pending-call presentation: a fetch card titled by the URL.
 *
 * @param args - the raw tool arguments; only `url` feeds the view.
 * @returns the generic card view (`kind: 'fetch'`) shown while the call runs.
 */
export function presentFetchCall(args: { url: string }): GenericCallView {
  return { card: 'generic', title: args.url, kind: 'fetch', rawInput: args.url }
}

/**
 * The `web_fetch` tool's private `tool/result` `meta` payload: the fetch summary
 * a UI cannot recover from the model-facing render text without reparsing its
 * header line. Attached opaquely (as `JsonValue`) on the tool result and
 * persisted with the session log, so `presentResult` reproduces the fetch card
 * on replay. The body itself is already markdown in the result content, so it is
 * not duplicated here (see the web-result-card Agent Note).
 */
export interface WebFetchMeta {
  /** The final URL after allowed redirects. */
  url: string
  /** HTTP status code of the fetched response. */
  statusCode: number
  /** True when the result holds less than the whole page: more parts follow, or the text itself stops before the page does. */
  truncated: boolean
}

/**
 * Project a `web_fetch` value into its replayable presentation meta ({@link WebFetchMeta} as
 * opaque JSON). `truncated` says the card shows less than the whole page, for either reason the
 * model-facing text gives: another part follows, or the text itself stops before the page does.
 *
 * @param value - the canonical `web_fetch` value.
 * @returns the URL, status code, and whether the result is partial.
 */
export function fetchMetaFromValue(value: WebFetchOutput): JsonValue {
  return { url: value.url, statusCode: value.statusCode, truncated: value.truncated || value.next !== undefined }
}

/**
 * Narrow opaque live or replayed result metadata to a {@link WebFetchMeta}.
 * Malformed metadata returns `undefined` so presentation can fall back to the
 * generic card instead of throwing during replay.
 *
 * @param meta - result metadata.
 * @returns the validated fetch meta, or `undefined` for absent or malformed data.
 */
export function fetchMetaFromResult(meta: unknown): WebFetchMeta | undefined {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return undefined
  const { url, statusCode, truncated } = meta as Record<string, unknown>
  if (typeof url !== 'string' || typeof statusCode !== 'number' || typeof truncated !== 'boolean') return undefined
  return { url, statusCode, truncated }
}

/**
 * Completed-call presentation: a `web` fetch card carrying the retrieval summary
 * from `meta`. It sets no `content` copy — a UI without the `web` capability
 * falls back to the raw `tool/result` content, the already-markdown body (see the
 * web-result-card Agent Note).
 *
 * @param args - the raw tool arguments; `url` becomes the result-state title so a
 *   window-truncated replay that dropped the call head still has one.
 * @param result - the final model-facing tool result; `meta` carries the summary.
 * @returns the fetch result view, or `undefined` (generic card) on failure or
 *   malformed meta.
 */
export function presentFetchResult(args: { url: string }, result: ToolResult): WebFetchResultView | undefined {
  if (result.isError) return undefined
  const meta = fetchMetaFromResult(result.meta)
  if (meta === undefined) return undefined
  return {
    card: 'web',
    kind: 'fetch',
    title: args.url,
    url: meta.url,
    statusCode: meta.statusCode,
    truncated: meta.truncated,
  }
}

/**
 * Register the `web_fetch` tool and its system-prompt guidance.
 *
 * @param ctx - context whose `tools` and `systemPrompt` registries receive the
 *   registrations; both are effect-scoped and unregister on plugin dispose.
 * @param timeoutMs - the cooperative tool-call budget (ms) attached as the tool's
 *   `ToolDefinition.timeoutMs` for `@neo/tool-call-timeout-policy` to enforce. A second reading
 *   through the fallback provider is given what the first reading left of it.
 * @param limits - the time budget and memory limit of the worker that extracts HTML and PDF text,
 *   and the PDF page limit.
 */
export function applyWebFetchTool(ctx: Context, timeoutMs: number, limits: DocumentLimits): void {
  ctx.systemPrompt.section({
    name: 'tool:web_fetch',
    order: 111,
    text: 'Use the web_fetch tool to read a specific HTTP(S) URL (for example a result from web_search). It returns the main content of a web page as markdown, or the text of a PDF, one part at a time: when the result says more follows, call it again with the start it gives. Cite the URL as a markdown link when you use its content.',
  })

  // Documents read through this registration, kept briefly so a later part needs no second fetch.
  const documents = new DocumentCache()
  const reportFailure = (failure: unknown): void => {
    ctx.logger.warn(`web_fetch: an extraction worker ended without a reply: ${String(failure)}`)
  }
  const fallbackHost: SecondReadingHost = {
    fetchFallback: (request, signal) => ctx.web.fetchFallback(request, signal),
    limits,
    reportExtractionFailure: reportFailure,
    reportFailure: (failure) => {
      ctx.logger.warn(`web_fetch: the fallback fetch provider gave no page, the first reading is returned: ${String(failure)}`)
    },
  }

  ctx.tools.register(defineTool({
    name: 'web_fetch',
    description: 'Fetch an HTTP(S) URL and return its main content as markdown, one part at a time. Reads PDFs too.',
    parameters: {
      url: { type: 'string', required: true, description: 'The HTTP(S) URL to fetch.' },
      start: { type: 'integer', description: 'Character offset to read from (default 0).' },
      max_chars: { type: 'integer', description: `Most characters to return (default ${WEB_FETCH_DEFAULT_CHARS}, max ${WEB_FETCH_MAX_CHARS}).` },
      format: { type: 'string', enum: ['markdown', 'raw'], description: 'markdown (default): main content. raw: an HTML page as received.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          statusCode: { type: 'integer', required: true },
          kind: { type: 'string', required: true, enum: ['markdown', 'html', 'text', 'pdf'] },
          title: { type: 'string' },
          author: { type: 'string' },
          published: { type: 'string' },
          site: { type: 'string' },
          wordCount: { type: 'integer' },
          pages: { type: 'integer' },
          content: { type: 'string', required: true },
          start: { type: 'integer', required: true },
          totalChars: { type: 'integer', required: true },
          next: { type: 'integer', description: 'Pass as start to read the next part; absent at the end.' },
          truncated: { type: 'boolean', required: true, description: 'The text stops before the document ends.' },
        },
      },
      render: (args, value) => [{ type: 'text', text: formatFetchOutput(value, args.format) }],
      presentationMeta: (_args, value) => fetchMetaFromValue(value),
    },
    timeoutMs,
    // Provider reads do not mutate parent-agent state.
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = parseFetchArgs(args)
      // One registration serves every session: a document is remembered for the session that read it.
      const reader = exec.agent?.id ?? ''
      // A first part is always read fresh; a later part comes from the same snapshot when it is still remembered.
      let document = input.start > 0 ? documents.get(reader, input.url, input.format) : undefined
      if (document === undefined) {
        const startedAt = performance.now()
        const result = await ctx.web.fetch({ url: input.url }, exec.signal)
        const firstDocument = await documentFromFetch(result, input.format, limits, exec.signal, reportFailure)
        const remainingMs = timeoutMs - (performance.now() - startedAt)
        const first = { result, document: firstDocument, format: input.format, remainingMs }
        // Whichever reading is kept is the one remembered, so a later part never asks either provider again.
        document = await secondReading(first, exec.signal, fallbackHost) ?? firstDocument
        documents.set(reader, input.url, input.format, document)
      }
      return partOfDocument(document, input.start, input.maxChars)
    },
    presentCall: presentFetchCall,
    presentResult: (args, result) => presentFetchResult(args, result),
  }))
}
