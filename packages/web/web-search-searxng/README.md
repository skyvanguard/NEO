# @neo/web-search-searxng

A [SearXNG](https://docs.searxng.org)-backed `WebSearchProvider` for the harness [web capability seam](../web/README.md) (`ctx.web`). It sends one `GET /search?format=json` to a self-hosted instance and maps the flat `results[]` into the seam's normalized `WebSearchResult`. No API key and no model turn are involved, so a search query never leaves for a cloud search vendor under the operator's identity. The base bundle selects this provider.

This is an **implementation** package: it registers a provider into `ctx.web`, it does not own the `ctx.web` key and it does not register a model-facing tool (that is `@neo/tool-web`). Like `@neo/llm-pi-ai`, it is a function/namespace plugin (`inject: ['web']`) that registers its backend, not a default-export service.

## Config

| Key | Default | Meaning |
|---|---|---|
| `baseURL` | `http://127.0.0.1:8888` | Absolute http(s) URL of the instance; `/search` is appended to its path, so a reverse-proxy prefix (`https://host/searxng/`) is kept. Anything else makes the provider unavailable. |
| `maxResults` | `10` | Provider-side cap on returned sources when a request carries no `maxResults`. Must be a positive integer. |
| `timeoutMs` | `15000` | Wall-clock budget for one search, response body included. |

```yaml
- id: web-search-searxng
  name: '@neo/web-search-searxng'
  config:
    baseURL: http://127.0.0.1:8888
```

The instance must have the `json` format enabled (`search.formats` in its `settings.yml`); without it the instance answers HTML and the search fails with a message that names the switch.

## Mapping

SearXNG returns no generated answer, so `content` is omitted. Each row maps to a `WebSearchSource`: `url` ← `url` (a row without one is dropped), `title` ← `title`, `snippet` ← `content`, `publishedAt` ← `publishedDate`. A request's `maxResults` replaces the configured cap; the seam enforces the final bound.

A request's refinements are sent as SearXNG's own parameters, each only when the request carries it:

| Request field | Query parameter | What the instance does with it |
|---|---|---|
| `page` | `pageno` | Returns that page of the merged result list; past the first page, an engine without paging is left out of the search. |
| `timeRange` | `time_range` (`day`, `week`, `month`, `year`) | Passes the window to the engines that support one; an engine that does not is left out of that search. |
| `language` | `language` | Passes the language to the engines; accepts a lowercase language with an optional region (`es`, `fil`, `pt-BR`). |

An instance answers HTTP 400 to a value it does not accept (a `pageno` below 1, an uppercase language, a script subtag such as `zh-Hans-CN`), which surfaces as `SearXNG returned HTTP 400`. `@neo/tool-web` validates and normalizes the model's arguments so they do not get that far; another caller of `ctx.web.search()` must send values of this shape itself.

Provider failures surface as `WebError` `WEB_PROVIDER_ERROR`; a caller's cancellation surfaces as `WEB_ABORTED`. HTTP redirects are refused before the `Location` target is contacted.

## Model Experience

Indirectly, through [`@neo/tool-web`](../tool-web/README.md), which retains this provider's `maxResults`-bounded URLs, titles, snippets and publication dates, or its exact failures — `SearXNG baseURL must be an absolute http(s) URL`, `SearXNG search aborted`, `SearXNG search timed out after <timeoutMs> ms`, `SearXNG search request failed: <error>`, `SearXNG returned HTTP <status>`, and `SearXNG returned a non-JSON body; enable the \`json\` format in the instance settings.yml (search.formats)` — under the consumer's error wrapper.

#### KV Cache effect

No direct invalidation; the named consumer owns any request-prefix changes.

## Known Limitations and Deferred Work

- **A refinement is only as good as the engines behind the instance** — `time_range` and `language` are forwarded to each engine, and SearXNG leaves out of the search the engines that cannot apply a time range or serve a later page; with few engines enabled, a refined search can return fewer results or none.
- **An HTTP 400 does not say which parameter the instance refused** — the provider reports the status only; the instance's own log has the reason.
- **Engine failures are not surfaced** — the response's `unresponsive_engines` list (rate limits, CAPTCHAs) is not read, so a search served by one engine out of several looks the same as a healthy one.
- **Only `baseURL`/`maxResults`/`timeoutMs` are exposed** — SearXNG's other controls (`categories`, `engines`, `safesearch`) wait on provider-neutral Service Definition fields ([seam Agent Note](../../../.agents/notes/implemented/architecture/2026-06-24-web-capability-seam.md)).
