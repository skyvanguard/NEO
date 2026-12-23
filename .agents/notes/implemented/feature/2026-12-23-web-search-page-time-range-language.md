# Agent Note: web_search asks for a page, a recency window and a language

Status: implemented

## Problem

`web_search` took a query and nothing else. A research task could not ask for the second page of results, could not restrict a search to recent material, and could not ask for sources in the language of the question: the only move left was to reword the query and hope. The seam's `WebSearchRequest` carried `query` and `maxResults`, so no caller of `ctx.web.search()` could ask either. The provider the base bundle selects, SearXNG, has all three controls on its search API.

## Decision

`web_search` gains three optional arguments — `page` (integer, from 1), `time_range` (`day`, `week`, `month`, `year`) and `language` (a language code with an optional region) — and `WebSearchRequest` gains the matching optional fields `page`, `timeRange` and `language`. The seam passes them through untouched.

Each provider applies what its API can express. SearXNG sends `pageno`, `time_range` and `language`. Exa sends `timeRange` as `startPublishedDate` (1, 7, 30 or 365 days back) and ignores the other two, because its search endpoint has no paging and no language control. Perplexity sends `timeRange` as `search_recency_filter`, in place of the configured `searchRecency`, and ignores the other two.

The model's arguments are validated where they enter, in `@neo/tool-web`. The schema rejects a non-integer `page` and a `time_range` outside its four values. `parseSearchArgs` rejects a `page` below 1 and a `language` that is not a 2- or 3-letter code with an optional 2-letter region, and returns an accepted language in canonical case. Both rules were set against a real SearXNG instance (2026.8.4): it answers HTTP 400 to `pageno=0`, to `ES`, to `EN-us`, to `zh-Hans-CN` and to `es-419`, and 200 to `es`, `fil`, `en-US` and `es-py`; it accepts `week` although its API page lists only `day`, `month` and `year`.

The parameter descriptions are one short sentence each, because the schema is part of every request's prefix.

## Alternatives considered

- **Report dropped refinements in the result.** A provider would list the fields it could not apply (`ignored: ['page', 'language']`) and the tool would tell the model. This is the honest form of a best-effort control, and the seam note's own rule is that a control is added once providers can honor it honestly. It is not done now because it adds a field to the output declaration every request carries, to serve two providers that no shipped bundle selects. It should be done when a deployment selects Exa or Perplexity; until then the limitation is written in each README.
- **Fail a search whose provider cannot apply a requested refinement.** Rejected: a model that asks for Spanish results from Exa is better served by results than by an error, and `page` is the only one of the three where silence misleads.
- **Put the controls on the provider's config instead of the request.** Perplexity already has `searchRecency` there. Rejected because the need changes per search, not per deployment: the same session wants this week's news in one call and any date in the next.
- **Accept any BCP 47 tag for `language`.** Rejected: SearXNG refuses script subtags and numeric regions with a bare HTTP 400, so the tool would pass on a value that is certain to fail with a message that does not name it.
- **A free `since` date instead of a fixed window.** Exa could express it; SearXNG and Perplexity cannot. The four windows are the intersection.
- **Make `page` continue the capped list.** The tool keeps the first `searchMaxResults` sources of a provider page, so page 2 skips the rest of page 1. Continuing exactly would mean fetching and re-slicing provider pages per call; raising `searchMaxResults` gives the same sources for less machinery.

## Consequences

- Under SearXNG all three refinements work. Under Exa or Perplexity `page` and `language` do nothing and the model is not told, so asking for page 2 returns the first page again. This is recorded as a known limitation in the READMEs of `@neo/tool-web`, `@neo/web`, `@neo/web-search-exa` and `@neo/web-search-perplexity`.
- The Exa and Perplexity mappings are tested against stubbed endpoints only. No API key for either was available, so neither was run against the live service.
- `ctx.web.search()` does not validate the new fields. A plugin that calls it directly with a value the backend refuses gets that provider's `WEB_PROVIDER_ERROR`.
- The `web_search` schema grows by three optional properties, which changes the request prefix once at deployment.
- `@neo/web-search-searxng` had no README; it has one now, including the instance behaviours this change relied on.
