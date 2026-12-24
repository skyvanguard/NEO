/**
 * Vocabulary for the web capability seam (`ctx.web`). Search and fetch deliberately share one
 * seam so provider selection, cancellation, errors, and product configuration have one owner,
 * while retaining separate request and result types.
 * @module @neo/web/types
 */

import { HarnessError } from '@neo/llm'

/** A recency window for search results: published within the last day, week, month, or year. */
export type WebSearchTimeRange = 'day' | 'week' | 'month' | 'year'

/**
 * What one search-capable backend is asked for. `maxResults` is a `@neo/tool-web`-layer
 * bound passed through unchanged and enforced on the way back by the seam (see
 * {@link WebSearchResult}). `page`, `timeRange`, and `language` are optional refinements:
 * a provider applies each one its API can express and ignores the others, so a caller
 * cannot assume a refinement took effect without knowing the selected provider.
 */
export interface WebSearchRequest {
  readonly query: string
  /** 1-based page of the provider's result list; omitted = the first page. */
  readonly page?: number
  /** Only results published within this window; omitted = any date. */
  readonly timeRange?: WebSearchTimeRange
  /** Preferred result language as a language code, optionally with a region (`es`, `en-US`); omitted = the provider's default. */
  readonly language?: string
  /**
   * Upper bound on returned sources; the seam truncates to it. Omitted = no
   * bound. `@neo/tool-web` always sets it. A provider whose API supports a
   * result-count control (Exa's `numResults`) should apply it at the request
   * layer as a cost/latency optimization; the seam enforces the bound
   * regardless.
   */
  readonly maxResults?: number
}

/**
 * Normalized search outcome. `content` is optional provider-generated answer
 * text or summary (Exa and SearXNG return none; Perplexity returns a
 * generated answer).
 * `sources[]` is the portable citation shape. `truncated` is set by the seam
 * when it cut `sources[]` down to `maxResults`.
 */
export interface WebSearchResult {
  /** Optional provider-generated answer text, search context, or summary. */
  readonly content?: string
  /** Citeable sources, already truncated to the request's `maxResults`. */
  readonly sources: readonly WebSearchSource[]
  /** True when the seam dropped sources to honor `maxResults`. */
  readonly truncated: boolean
}

/**
 * One citeable source. A source always has a URL; `title`, `snippet`, and
 * `publishedAt` are optional because not every provider returns them — forcing
 * adapters to invent them would make the seam lie (Perplexity citations may be
 * URL-only). `@neo/tool-web` renders `title ?? hostname(url)` for display.
 */
export interface WebSearchSource {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
  /** Publication/crawl timestamp as a provider-supplied ISO-8601 string. */
  readonly publishedAt?: string
}

/**
 * What one fetch-capable backend is asked to retrieve. The request deliberately
 * omits timeout, format, prompt, and extraction controls: cancellation is a
 * direct execution argument, while presentation and higher-level LLM concerns
 * belong outside safe retrieval.
 */
export interface WebFetchRequest {
  readonly url: string
}

/**
 * Normalized fetch outcome. A successful network fetch of a non-2xx response is
 * a result, not an error: the status code is part of the fetched resource
 * state. {@link WebError} is reserved for failures to safely retrieve or
 * represent the resource.
 */
export interface WebFetchResult {
  /** The final URL after allowed redirects (the request URL is in the request). */
  readonly url: string
  /** HTTP status code of the fetched response. */
  readonly statusCode: number
  /** The body, classified by content kind: decoded text, or the bytes of a PDF. */
  readonly body: WebFetchBody
  /** True when the provider cut the body at its size cap, so `body` holds only the start of the resource. */
  readonly truncated: boolean
}

/**
 * The body of a fetched resource. A CLOSED discriminated union owned by
 * `@neo/web`: the provider classifies the kind and `@neo/tool-web` renders it, so a
 * new kind is a coordinated change across known packages, not a plugin
 * extension. Consumers `switch` on `kind` exhaustively, so adding a kind breaks
 * compilation at every consumer until handled. Each arm stays its own object
 * literal even where fields coincide, so an arm can gain fields the others lack.
 *
 * `html` and `text` carry the decoded text. `pdf` carries the file's bytes,
 * whole: turning them into text is CPU-bound parsing of untrusted input, which
 * the consumer runs off the thread that serves other sessions, and a PDF cut
 * short cannot be read at all (its cross-reference table is at the end).
 */
export type WebFetchBody =
  | { readonly kind: 'html'; readonly content: string }
  | { readonly kind: 'text'; readonly content: string }
  | { readonly kind: 'pdf'; readonly bytes: Uint8Array }

/**
 * A search-capable backend. Registered with `ctx.web.registerSearchProvider`.
 * `id` is a stable string, unique within the search capability kind.
 */
export interface WebSearchProvider {
  readonly id: string
  /** Cheap local usability check; must not make network calls. */
  available(): boolean
  /** Run one search; honor `signal` for cancellation. */
  search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult>
}

/**
 * A fetch-capable backend. Registered with `ctx.web.registerFetchProvider`.
 * `id` is a stable string, unique within the fetch capability kind.
 */
export interface WebFetchProvider {
  readonly id: string
  /** Cheap local usability check; must not make network calls. */
  available(): boolean
  /** Retrieve one URL; honor `signal` for cancellation. */
  fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult>
}

/**
 * Typed web error with a machine-routable, open-string `code` and chained `cause`.
 * Consumers must tolerate provider-specific codes. Shared codes cover unavailable,
 * missing, unusable, ambiguous, or duplicate providers, cancellation, and provider failure;
 * the local fetch provider additionally distinguishes invalid or blocked URLs, redirects,
 * size and timeout limits, and unsupported content types. Tool execution exposes the code in
 * structured error metadata.
 */
export class WebError extends HarnessError {}
