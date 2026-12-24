# @neo/web

English | [中文](README.zh.md)

The **`WebRuntime`** (`ctx.web`) defines WHAT web access the harness has — search the web, fetch a URL — over multiple providers, without binding the model contract to one vendor's API shape.

This package owns the Service Definition role of the web capability. Unlike shell/fs it spans two operations (search and fetch) on one seam, with potentially multiple providers each:

| Package | Role |
|---|---|
| `@neo/web` (this) | Service Definition: the service, provider registries, selection policy, request/result vocabulary, the `WebError` taxonomy |
| `@neo/web-search-exa` | Search provider: Exa |
| `@neo/web-search-perplexity` | Search provider: Perplexity |
| `@neo/web-fetch-http` | Fetch provider: anonymous public HTTP(S) |
| `@neo/web-fetch-browser` | Fetch provider: a headless browser in an isolated container, meant as the fallback |
| `@neo/tool-web` | Consumer: the model-facing `web_search` / `web_fetch` tool schemas over `ctx.web` |

Search and fetch share no request schema and no business logic, but they are deliberately one seam: `ctx.web` is a single web-access middle layer with one provider-selection policy owner, one abort/error vocabulary, and one product-facing "how this harness reaches the web" config surface. The `Search`/`Fetch` method pairs are deliberately parallel.

## Service API (`ctx.web`)

| Member | Semantics |
|---|---|
| `registerSearchProvider(provider)` / `registerFetchProvider(provider)` | Register a backend. Throws `WebError` `WEB_DUPLICATE_PROVIDER` on a duplicate id within that capability kind. Returns a disposer. Disposed with the calling fiber. |
| `search(request, signal?)` | Resolve the search provider and run one search. Enforces `request.maxResults` on the result (truncates `sources[]`, sets `truncated`). Throws `WebError` when the capability cannot run. |
| `fetch(request, signal?)` | Resolve the fetch provider and retrieve one URL. A non-2xx response is a result, not a throw. Throws `WebError` for failures to safely retrieve or represent the resource. |
| `fetchFallback(request, signal?)` | Retrieve one URL through the provider named by `fetchFallbackProvider`. Resolves `undefined` when the deployment names none. Throws `WEB_PROVIDER_CONFIGURED_MISSING` or `WEB_PROVIDER_CONFIGURED_UNAVAILABLE` when the named provider cannot run, and whatever the provider throws. |

Providers register **capabilities**, not tools. `@neo/tool-web` is the only owner of model-facing names, descriptions, prompt guidance, JSON schemas, and presentation.

## Selection

Selection never depends on registration, config, or HMR order. A capability has an explicit provider id (config `searchProvider`/`fetchProvider`, or env `$NEO_WEB_SEARCH_PROVIDER`/`$NEO_WEB_FETCH_PROVIDER` feeding the same fields), or auto-selects when exactly one usable provider is registered. `search()`/`fetch()` resolve the provider at execution time:

| Situation | Execution |
|---|---|
| configured id registered and `available()` | runs that provider |
| configured id not registered | `WEB_PROVIDER_CONFIGURED_MISSING` |
| configured id registered but unavailable | `WEB_PROVIDER_CONFIGURED_UNAVAILABLE` |
| no id, exactly one registered usable provider | runs it |
| no id, no usable provider | `WEB_PROVIDER_UNAVAILABLE` |
| no id, multiple usable providers | `WEB_PROVIDER_AMBIGUOUS` |

The failure branches throw `WebError`, whose structured code (plus message detail — the missing id, the ambiguous candidate set) is the direct callers route on. A provider's own `available()` is a cheap local check (credential presence, parseable config) that feeds this execution-time selection and **must not make network calls**; `@neo/tool-web` never calls it — the tool executes through `ctx.web.search()`/`fetch()` and routes on the thrown codes, so provider selection has one owner.

## Fetch fallback

A deployment may name a second fetch provider with `fetchFallbackProvider` (or `$NEO_WEB_FETCH_FALLBACK_PROVIDER`). `fetch()` never runs it; `fetchFallback()` runs only it. The seam does not decide when a first result is not good enough: the consumer does, and asks. [`@neo/tool-web`](../tool-web/README.md) asks when a page's HTML holds next to no readable text, and [`@neo/web-fetch-browser`](../web-fetch-browser/README.md) is the provider written for the slot ([decision](../../../.agents/notes/implemented/architecture/2026-12-23-web-fetch-browser-fallback.md)).

The slot has no auto-selection, and it requires `fetchProvider` to be set: with two fetch providers registered `fetch()` could not select one itself, and with the first one unavailable it would select the fallback. The service refuses to load with a fallback and no `fetchProvider`, and with the same id in both.

## Vocabulary

`WebSearchRequest` (`query`, `maxResults?`, and the refinements `page?`, `timeRange?`, `language?`) → `WebSearchResult` (`content?`, `sources[]`, `truncated`); each `WebSearchSource` has a required `url` and optional `title`/`snippet`/`publishedAt` (Perplexity citations may be URL-only). `WebFetchRequest` (`url`) → `WebFetchResult` (final `url`, `statusCode`, `body`, `truncated`); cancellation is a direct optional `AbortSignal` argument to `search()`/`fetch()`. `WebFetchBody` is a CLOSED discriminated union (`html` | `text` | `pdf`) owned here — consumers `switch` to exhaustiveness so a new kind breaks their compilation until handled. `html` and `text` carry the decoded text in `content`; `pdf` carries the file in `bytes`, whole, because reading its text is CPU-bound parsing of untrusted input that the consumer runs in a worker thread ([Agent Note](../../../.agents/notes/implemented/feature/2026-12-23-web-fetch-reads-pdf.md)). See `src/types.ts` for the full contracts and the `WebError` code taxonomy.

## Search refinements

`page` (1-based), `timeRange` (`day`, `week`, `month`, `year`) and `language` (a language code with an optional region) are optional, and the seam passes them through untouched: a provider applies each one its API can express and ignores the others. A caller that needs a refinement to have taken effect must know which provider is selected.

| Provider | `page` | `timeRange` | `language` |
|---|---|---|---|
| [`searxng`](../web-search-searxng/README.md) | `pageno` | `time_range` | `language` |
| [`exa`](../web-search-exa/README.md) | ignored (the API has no paging) | `startPublishedDate`, that many days back | ignored (the API has no language control) |
| [`perplexity`](../web-search-perplexity/README.md) | ignored | `search_recency_filter`, in place of the configured `searchRecency` | ignored |

The seam does not validate these fields. `@neo/tool-web` validates them where the model's arguments enter; another caller of `ctx.web.search()` sends what it sends, and a value the backend refuses comes back as that provider's `WEB_PROVIDER_ERROR`.

## Model Experience

Indirectly, through `@neo/tool-web`, which retains bounded normalized provider data or the exact configured-provider, unavailable-provider, no-provider, multiple-provider, and `Error: <message>` failures while this registry contributes no prompt or schema itself.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **No observation surface** — no provider-change event and no capability-status query; availability is observed only by executing `search()`/`fetch()` and routing the thrown `WebError` codes, and the no-provider failure is the generic `WEB_PROVIDER_UNAVAILABLE` with no per-provider reason enumeration ([Agent Note](../../../.agents/notes/archived/simplification/2026-07-04-drop-unconsumed-web-observation-surface.md)).
- **Search refinements are best-effort and unreported** — `page`, `timeRange` and `language` are applied only where the selected provider's API has them, and `WebSearchResult` does not say which were dropped ([Agent Note](../../../.agents/notes/implemented/feature/2026-12-23-web-search-page-time-range-language.md)). Domain filters, regional hints and search depth are still absent from `WebSearchRequest`.
- **A `pdf` body is bytes, not text** — the seam does not read PDFs; a consumer of `fetch()` that wants the text extracts it itself, as [`@neo/tool-web`](../tool-web/README.md#reading-a-pdf) does, and one that only handles text must still handle the arm.
- **Provider-backed page extraction is out of scope of `fetch()`** — a Firecrawl/Tavily-style `web_extract` capability is deferred rather than widening the fetch operation.
