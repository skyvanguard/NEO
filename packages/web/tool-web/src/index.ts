/**
 * Model-facing `web_search` and `web_fetch` tools over `ctx.web`. This package owns schemas,
 * validation, prompt guidance, limits, and presentation, never concrete providers. Enablement
 * controls tool registration; an enabled tool remains visible when its provider is unavailable
 * and fails with a structured error at execution time.
 * @module @neo/tool-web
 */

import type { Context } from '@neo/cordis'
import z from '@neo/schemastery'
import type {} from '@neo/web'
import { applyWebSearchTool, WEB_SEARCH_MAX_RESULTS } from './search.ts'
import { applyWebFetchTool } from './fetch.ts'

export { WEB_SEARCH_MAX_RESULTS, applyWebSearchTool, formatSearchOutput, parseSearchArgs, presentSearchCall, presentSearchResult, searchMetaFromValue, searchMetaFromResult } from './search.ts'
export type { WebSearchArgs, WebSearchMeta } from './search.ts'
export {
  WEB_FETCH_DEFAULT_CHARS,
  WEB_FETCH_MAX_CHARS,
  applyWebFetchTool,
  formatFetchOutput,
  parseFetchArgs,
  partOfDocument,
  presentFetchCall,
  presentFetchResult,
  fetchMetaFromValue,
  fetchMetaFromResult,
} from './fetch.ts'
export type { WebFetchArgs, WebFetchInput, WebFetchMeta, WebFetchOutput } from './fetch.ts'
export type { DocumentLimits, ExtractionFailureReport, WebDocument, WebDocumentKind, WebFetchFormat } from './document.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-web'

/** Services required by the web tool suite. */
export const inject = ['tools', 'web', 'systemPrompt']

/** Default cooperative tool-call timeout budget (ms) for the web tools. */
export const DEFAULT_WEB_TOOL_TIMEOUT_MS = 30_000

/**
 * Default wall-clock budget (ms) for extracting one page's main content in the worker thread.
 * A 2 MB article takes about four seconds on the reference host, so this leaves room for a page
 * at the 5 MB download cap and for a slower machine, and with the whole-page fallback's half
 * share on top it still fits inside the default 30-second tool-call budget.
 */
export const DEFAULT_FETCH_EXTRACT_TIMEOUT_MS = 15_000

/**
 * Default memory limit (MiB) of the extraction worker, for its old-generation heap and again for
 * the memory it holds outside the heap. Extracting a 5 MB page peaks well below it on the heap,
 * and reading a 492-page PDF holds 12 MB outside it; a document built to exhaust memory kills its
 * worker, not the host.
 */
export const DEFAULT_FETCH_EXTRACT_MEMORY_MB = 512

/**
 * Default cap on the pages read from one PDF. At a few thousand characters a page this is over a
 * million characters of text, which is already forty default parts; the extraction time budget
 * usually ends the reading of a dense document before this does.
 */
export const DEFAULT_FETCH_PDF_MAX_PAGES = 500

/** Plugin config: which web tools to register, the source cap, per-tool budgets, and the extraction worker's limits. */
export interface Config {
  /** Register `web_search`. Defaults to true. */
  search?: boolean
  /** Register `web_fetch`. Defaults to true. */
  fetch?: boolean
  /** Upper bound on sources returned by one `web_search` call. */
  searchMaxResults?: number
  /** Cooperative timeout budget (ms) for `web_fetch`. Defaults to 30000. */
  fetchTimeoutMs?: number
  /** Cooperative timeout budget (ms) for `web_search`. Defaults to 30000. */
  searchTimeoutMs?: number
  /** Wall-clock budget (ms) for extracting one page in the worker thread. Defaults to 15000. */
  fetchExtractTimeoutMs?: number
  /** Memory limit (MiB) of the extraction worker thread, for its heap and again for what it holds outside it. Defaults to 512. */
  fetchExtractMemoryMb?: number
  /** The most pages read from one PDF. Defaults to 500. */
  fetchPdfMaxPages?: number
}

export const Config: z<Config> = z.object({
  search: z.boolean().default(true),
  fetch: z.boolean().default(true),
  searchMaxResults: z.number().default(WEB_SEARCH_MAX_RESULTS),
  fetchTimeoutMs: z.number().default(DEFAULT_WEB_TOOL_TIMEOUT_MS),
  searchTimeoutMs: z.number().default(DEFAULT_WEB_TOOL_TIMEOUT_MS),
  fetchExtractTimeoutMs: z.number().default(DEFAULT_FETCH_EXTRACT_TIMEOUT_MS),
  fetchExtractMemoryMb: z.number().default(DEFAULT_FETCH_EXTRACT_MEMORY_MB),
  fetchPdfMaxPages: z.number().default(DEFAULT_FETCH_PDF_MAX_PAGES),
})

/** Complete config after schemastery applies every field default. */
type ResolvedConfig = Required<Config>

/** The longest delay a Node timer takes; a longer one is coerced to 1 ms. */
const MAX_NODE_TIMER_DELAY_MS = 2_147_483_647

/** Configured counts, timeouts, the memory limit, and the page limit must be positive integers. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`tool-web: ${name} must be a positive integer`)
  }
}

/**
 * Register the enabled web tools. `search`/`fetch` default to true; a product
 * that wants only one disables the other in config. Each tool's cooperative
 * timeout budget (`fetchTimeoutMs`/`searchTimeoutMs`, default 30000) is resolved
 * here and attached to the tool as `ToolDefinition.timeoutMs` for
 * `@neo/tool-call-timeout-policy` to enforce. The tools' disposers are
 * fiber-scoped (the effect-based registries clean up on dispose), so no manual
 * teardown is needed.
 */
export function apply(ctx: Context, config: Config): void {
  // schemastery (Config) has already filled every defaulted field.
  const resolved = config as ResolvedConfig
  assertPositiveInteger('searchMaxResults', resolved.searchMaxResults)
  assertPositiveInteger('fetchTimeoutMs', resolved.fetchTimeoutMs)
  assertPositiveInteger('searchTimeoutMs', resolved.searchTimeoutMs)
  assertPositiveInteger('fetchExtractTimeoutMs', resolved.fetchExtractTimeoutMs)
  // This one is a timer in this package: past Node's maximum it would fire at once and fail every extraction.
  if (resolved.fetchExtractTimeoutMs > MAX_NODE_TIMER_DELAY_MS) {
    throw new Error(`tool-web: fetchExtractTimeoutMs must be no greater than ${MAX_NODE_TIMER_DELAY_MS}`)
  }
  assertPositiveInteger('fetchExtractMemoryMb', resolved.fetchExtractMemoryMb)
  assertPositiveInteger('fetchPdfMaxPages', resolved.fetchPdfMaxPages)
  if (resolved.search) {
    applyWebSearchTool(ctx, resolved.searchMaxResults, resolved.searchTimeoutMs, resolved.fetch)
  }
  if (resolved.fetch) {
    applyWebFetchTool(ctx, resolved.fetchTimeoutMs, {
      timeoutMs: resolved.fetchExtractTimeoutMs,
      memoryMb: resolved.fetchExtractMemoryMb,
      pdfMaxPages: resolved.fetchPdfMaxPages,
    })
  }
}
