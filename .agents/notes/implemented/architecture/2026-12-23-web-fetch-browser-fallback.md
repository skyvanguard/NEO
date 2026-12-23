# Agent Note: `web_fetch` reads a page a second time through a fallback fetch provider

Status: implemented

## Problem

`web_fetch` reads the HTML a server sends and runs no script. A page built in the browser by JavaScript therefore returns its shell: a few words, often a line asking for JavaScript, and the closing line `No readable text was found in this page; it may be built by JavaScript`. A site that refuses programs answers with a status such as 403 and a page that holds a script and next to no text. In both cases the model gets nothing to read and the only advice the tool can give is `format: raw`.

Reading such a page takes a browser. A browser is a second way to perform the operation the [web capability seam](2026-06-24-web-capability-seam.md) already names, "retrieve this URL", with a very different cost: about a second or more per page, a container with a 2 GiB limit, and a large program running hostile content. It must be used only when it can help, and the question was where that decision and that second provider belong. The seam selects one provider per capability; a second fetch provider registered beside the first makes `fetch()` fail with `WEB_PROVIDER_AMBIGUOUS`.

Two constraints bound the answer. No tool description, parameter, output schema or system-prompt text may change: the request prefix is what a model server caches, and a deployment with a 512K context re-reads for minutes when it changes. And the feature must be invisible when it is off or broken: a `web_fetch` call that works today must return the same thing.

## Decision

**The seam gets a named fallback slot.** `WebRuntimeConfig.fetchFallbackProvider` (or `$NEO_WEB_FETCH_FALLBACK_PROVIDER`) names one registered fetch provider, and `ctx.web.fetchFallback(request, signal)` runs it and nothing else. It resolves `undefined` when the deployment names none, and throws the configured-provider codes when the named one is missing or unavailable. `fetch()` is unchanged and never runs the fallback. The slot has no auto-selection, and the service refuses to load when a fallback is named without `fetchProvider`, or with the same id in both: otherwise `fetch()` would have two candidates, or would select the fallback while the first provider is unavailable.

**The consumer decides when to ask.** Whether a result is good enough is known only after extraction, which `@neo/tool-web` owns. `packages/web/tool-web/src/fallback.ts` asks for a second reading when all of this holds: the call asked for `markdown`; the body is HTML and was converted; the status is 2xx, or 401, 403, 429 or 503; the converted text has fewer than 40 words (`MIN_READABLE_WORDS`, the floor the extraction already uses to treat main content as next to nothing; like the extraction library, the count takes a character of a script written without spaces as one word); and the HTML has a `<script>` element. The second HTML goes through `documentFromFetch`, the same worker and the same limits, and replaces the first reading only when it is a 2xx HTML page that converts to 40 words or more, or, when the first reading was itself a 2xx page, to more text than the first. A refusal is replaced only by readable text: the few words a site refused a program with say what happened, and a few words of a consent or login page shown to the browser instead do not. The document that is kept is the one remembered for the session, so a later part does not ask either provider again. The fallback is asked at most once per call.

**The provider is an ordinary fetch provider.** [`@neo/web-fetch-browser`](../../../../packages/web/web-fetch-browser/README.md) registers under the id `browser` and returns a `WebFetchResult` with an HTML body. It applies the URL checks of `@neo/web-fetch-http` before it asks its render service, and the same-host rule to the URL the page ended on. How the browser is isolated is [its own note](2026-12-23-isolated-browser-render-service.md).

**A failed second reading is not a failed call.** Every failure of the fallback (no provider, socket absent, service busy, page blocked, timeout, extraction failure) is caught, logged as a warning and answered with the first reading. Only the caller's cancellation and the tool-call deadline end the call, as they do today. The wait for the provider is raced against its deadline, because a provider may have a step it cannot stop (a name lookup): the deadline holds whatever the provider does with its signal.

**The budget is derived from the tool call's.** The second reading is paid from what the first left of `fetchTimeoutMs`:

| Share | Value | Why |
|---|---|---|
| Kept to return | 1 s (`SECOND_READING_RETURN_MARGIN_MS`) | Ending a worker that was parsing a 4.5 MB page took 7 to 50 ms in seven runs of eight and 315 ms in one, on the reference host with a load average above 20. |
| Extraction of the second page | `fetchExtractTimeoutMs` (15 s) | The same promise the first page got; a rendered page is larger than its shell. |
| Fallback provider | the rest, and not started under 2 s (`SECOND_READING_MIN_FETCH_MS`) | The smallest page built by a script came back in 0.6 to 0.9 s. |

With the defaults (30 s) and a first reading of 1 to 2 seconds the provider may use 12 to 13 seconds; its own default budget is 10. With a 60-second tool call it may use over 40, and the provider's `timeoutMs` is what bounds it.

**Nothing the model is told changes.** The tool's name, description, parameters and output schema are the same bytes; no prompt section is added. A result read through the fallback has the same shape, and its `Fetched <url> (HTTP <status>)` line carries the URL and status the browser ended on. The one generated text that does change is the runtime API catalog `cordis_inspect` serves (`packages/extensions/tool-cordis/src/api-catalog.ts`): it lists `fetchFallback` under the `web` service. That text is a tool result, returned when the model asks for that service, and is in no description or prompt.

## Measurements

Two runs through the real tool against the running containers, on the reference host under a load average of about 40, with the default budgets (2026-12-23). Word counts are of the tool's whole text, its header lines included:

| Page | Before | After | Call | Of which browser |
|---|---|---|---|---|
| `quotes.toscrape.com/js/` (built by a script) | 27 words | 189 words, the quotes | 4.4 and 5.2 s | 2.3 and 2.4 s |
| `react.dev/learn` | read | read, browser not asked | 1.6 s both | none |
| `en.wikipedia.org/wiki/Paraguay` | read | read, browser not asked | 3.6 and 4.1 s | none |
| `www.npmjs.com/package/left-pad` (403 to a program) | HTTP 403 | HTTP 403: the browser got the same challenge page | 3.1 and 4.3 s | 2.1 and 3.5 s |
| `stackoverflow.com/questions/11227809` (403 to a program) | HTTP 403 | HTTP 403: the same | 4.2 and 10.1 s | 3.4 and 9.1 s |
| `example.com` (34 words and a script) | 34 words | 141 words | 2.4 and 4.3 s | 0.8 and 1.2 s |

A third run with a 60-second tool call gave the same results in 2.3 to 6.5 seconds per call. The two sites behind an interactive challenge stay unread, and cost the most: the browser waits on the challenge page until the network goes quiet, once for 9 seconds. The browser names itself (`HeadlessChrome` in its `User-Agent`) and uses no evasion; waiting 25 seconds on the challenge page changed nothing.

## Alternatives considered

- **A composite provider that wraps the HTTP provider and falls back inside `fetch()`.** A provider sees bytes, not extracted text: it cannot know that a 200 response reads as nineteen words, and it does not see the call's `format`, so a `raw` request could be rendered. It would also hide the HTTP provider behind another id, so a deployment could no longer configure or replace the first provider on its own.
- **The seam decides inside `ctx.web.fetch()`.** Same blindness, and it would make the Service Definition own a judgment about one consumer's output. The seam note keeps selection policy in the seam and everything about what the model reads in the consumer.
- **`tool-web` names the browser provider by id.** A consumer would then select a provider, which the seam reserves to deployment configuration, and the tool would depend on one implementation's name.
- **A second tool, or a `render` parameter on `web_fetch`.** Either changes the request prefix, which is ruled out, and hands the model a decision it has no way to make before it has seen the page.
- **Always render.** Every page would cost a browser, including the ones plain HTTP reads in a second, and every page would be exposed to the larger attack surface. Two of the six measured pages need no browser at all.
- **Ask only when the extraction found no text at all.** That is the literal condition of the closing line, and it misses the common case: a shell that says "You need to enable JavaScript to run this app" is a handful of words, not zero. The 40-word floor is the one the extraction already applies.
- **Recognize frameworks or challenge vendors by markers in the HTML.** A list that goes stale, for a decision the word count and the script element already make.
- **Wait on a challenge page, or make the browser look like a person's.** Waiting was measured and does not help. Disguising the browser is evasion of a control a site chose to apply, and is not done.
- **Guess the budgets.** A fixed "10 seconds for the browser" inside the tool would overrun a tool call whose first reading was slow. The shares are computed from what is left, and the constants are measurements.

## Consequences

- A deployment that runs the containers and sets `fetchFallbackProvider: browser` reads pages built by JavaScript. One that does not is unchanged: `fetchFallback()` resolves `undefined` and no second reading happens.
- The decision is a word count. A page whose shell already has 40 words is not read again though its content is missing; a short, complete page that carries a script is rendered once for nothing. Both are stated in the tool's README.
- A page read a second time costs the browser's time on top of the first reading, inside the same tool-call budget. A call that would have returned in 2 seconds can take 5.
- While the fallback provider is named but unavailable, each call that wants a second reading logs one warning. That is the operator's signal that the containers are down.
- A new fetch provider that wants to be the fallback needs nothing from `tool-web`: it registers with `ctx.web` and the deployment names it.
- The first provider and the fallback apply the same URL and same-host rules because the second imports them from the first. `@neo/web-fetch-http` now exports `validateFetchUrl`, `assertPublicHost`, `staysOnSameHost`, and `isBlockedAddress` from the dependency-free `@neo/web-fetch-http/address`.
