# Agent Note: Remove the vendor web search provider

Status: implemented

## Problem

NEO inherited a default web composition built on the upstream vendor's hosted API. The upstream project had a complete web capability family (a provider registry, three search providers, a local fetch provider, stable model tools) and shipped none of it mounted, so the model could not look anything up unless a deployment wrote its own overlay. Its fix mounted `web_search` for every surface, served by a provider that made an auxiliary model request to the vendor's API and let the vendor's server-side search tool do the retrieval. It left `web_fetch` unmounted, so the default did not grant model-selected retrieval of arbitrary URLs.

That default needs the vendor's key and sends every query to the vendor. NEO's base bundle never used it: the fork's first commit already selected a local SearXNG instance for search and enabled fetch through the anonymous HTTP provider, and the comments on those rows give the reasons. SearXNG needs no API key and no model turn, so reconnaissance queries stay on operator-controlled infrastructure; fetch is on so that the model can retrieve a concrete URL during reconnaissance. The vendor provider stayed registered as an alternative a deployment could switch back to, together with a Web settings card that edited only its endpoint, search budget, and key.

## Decision

The vendor search provider is deleted with no replacement: its package, its base-bundle row, its settings namespace in the Web settings allowlist, its settings card and the write-only key control that only that card used, and the environment names that only it read. The commit that deleted the package records why: the base bundle already selected SearXNG, and with the card and its end-to-end scenario gone nothing used the provider.

Two upstream decisions are superseded with it. Search is no longer served by a model request to the vendor, and the default is no longer search without fetch.

### The default web composition today

`packages/bundle/base/cordis.patch.yml` mounts four rows for every mode:

| Row | Setting | Effect |
|---|---|---|
| `web` | `searchProvider: searxng`, `fetchProvider: http` | Both providers are selected by id, so selection does not depend on registration order, and an overlay can replace or disable either row. |
| `web-search-searxng` | `baseURL: http://127.0.0.1:8888` | Search goes to a SearXNG instance on loopback. The provider sends no credential and makes no model request; its own request timeout is 15 seconds. |
| `web-fetch-http` | defaults | Anonymous HTTP(S) retrieval. Private, loopback, link-local, and reserved targets are refused unless `allowPrivateAddresses` is set, and a pinned dispatcher validates the address at connect time, which closes the DNS-rebinding window. |
| `tool-web` | `fetch: true`, `searchTimeoutMs: 60000` | The model sees `web_search` and `web_fetch`. The search budget is 60 seconds, above the tool's provider-neutral 30-second default. |

The web tools request no approval of their own. Neither tool calls `ctx.approval`; a deployment that needs confirmation adds a `tools/pre-execute` policy, and the tool package defines no persistent URL or domain grants. The superseded upstream decision recorded the rest of that contract: the web tools execute outside the shell and filesystem sandbox and outside the approval presets, the shipped file-access mode governs file mutations only, and a restricted-network stance needs a `tools/pre-execute` policy or network confinement of its own. The tool package's README still states that it has no web-specific permission policy. What limits `web_fetch` by default is the provider's private-address guard, and the base bundle's comment adds that a host-level egress filter should remain the last line of defense. `allowPrivateAddresses` is for a deployment explicitly authorized to target internal infrastructure.

The Web client has no settings card for search. The SearXNG provider has no settings section; its address is composition.

### Surviving log tolerance

The removed provider wrote one log-only session event before each search: the resolved endpoint, the API version, and the exact secret-free request body, so that the auxiliary model request could be reconstructed from the session that caused it. Logs written before the removal still contain that event, of type `web/deepseek-search-llm-request` with data `{ endpoint, apiVersion, body }`, without an `ignorable` marker. The type stays in `RETIRED_SESSION_EVENT_TYPES`, so those logs keep opening and nothing consumes the record. The [feedback and anonymous-id removal](2026-11-27-remove-feedback-command-and-anonymous-user-id.md) owns that list and its rules.

## What the removed design had settled

**A provider resolves its credential inside every search.** The provider first froze the process environment at load, so a key entered or rotated in the running Models page never reached it. It was changed to resolve the same credential reference as the conversation adapter through the credentials service on each search, falling back to the launch environment only when that service was absent. Because provider availability is a synchronous question, an installed resolver counted as available and a missing credential failed the operation with a provider-specific code while the tool schema stayed registered.

**Search has its own endpoint.** The search request went to a different wire API of the vendor than chat did, so the two base URLs were configured separately.

**An auxiliary model request is recorded where it was caused.** A search that hides a complete model call inside a tool should leave that call reconstructable, without secrets, in the initiating session's log.

**The shipped composition owns its latency budget.** The 60-second search budget was set on the shipped `tool-web` row because that provider's request plus server-side retrieval needed it; the tool's provider-neutral default stayed at 30 seconds for custom providers. The row still sets 60 seconds, although the SearXNG provider's own 15-second timeout ends a stalled search first.

**The live source-block shape was never a reliable signal.** The vendor's endpoint could return a successful response without structured source blocks, so the live probe for that provider was registered and skipped; only unit tests pinned its response parsing.

## Alternatives considered

**Keep the provider registered as an alternative.** This was the fork's state from its first commit until the removal: SearXNG selected, the vendor provider mounted beside it with a comment saying a deployment could switch back. It was deleted when the cleanup found no user of it.

**Keep the upstream default of search without fetch.** Superseded at the fork's first commit. The upstream project rejected mounting fetch by default because it lets the model choose arbitrary URLs for anonymous outbound retrieval, and told deployments that accept broader retrieval to opt in. NEO opts in for its stated use and keeps the private-address guard on.

The removed design had also decided the following, and the first three still describe the composition.

**Mount only the tool package.** Rejected because tool schemas without registered providers make every default call fail; a shipped default must supply the implementations it intends.

**Keep the web rows in the Web surface's overlay.** Rejected because the rows are not surface-specific and an unexplained difference between the terminal and browser rosters is a defect; the shared base is their one home, as the [tool-roster decision](../feature/2026-07-31-even-out-shipped-tool-rosters.md) records.

**Raise the tool's provider-neutral timeout.** Rejected because custom providers and deployments have different latency expectations; the shipped row states its own budget.

**Read the stored key from the home `.env` in `cordis.yml`, or hoist it into the process environment.** Rejected because the credentials provider owns that document, environment values are read-only overrides, and hoisting would make a stored key impossible to rotate while bypassing the audited secret boundary.

## Consequences

`web_search` works only where a SearXNG instance answers at the configured address. It returns that instance's results and involves no model; there is no provider-side retrieval or synthesis. Search needs no key and makes no request to a model provider.

The default gives the model `web_fetch`: retrieval of any public URL it chooses, with no confirmation from the tool. That is the capability the upstream default withheld; the private-address guard, an optional `tools/pre-execute` policy, and host-level egress filtering are the controls.

Old logs keep an event type that no current code produces, and the persistence load path keeps an entry for it permanently.

A model-backed search provider can return as an ordinary search provider package. The points above say what it must carry: per-search credential resolution, an endpoint separate from chat, and a durable secret-free record of its auxiliary request under an event type of its own.

## Verification

`packages/web/` holds `tool-web`, `web`, `web-fetch-browser`, `web-fetch-http`, `web-search-exa`, `web-search-perplexity`, and `web-search-searxng`. The base bundle mounts `web-search-searxng` and `web-fetch-http` and no other search or fetch provider.

`packages/session/session-persistence/tests/coordinator-contract.ts` holds a case that writes a log containing the retired search request record, reopens it in a fresh backend lifecycle, derives the same model messages as without it, and loads the event back unchanged. `apps/web/tests/web-search-round.e2e.ts` drives `web_search` through the shipped SearXNG row against a local double.
