# Agent Note: Remove the first-party provider adapter and its first-run credential step

Status: implemented

## Problem

NEO inherited two production adapters for one LLM seam. The first-party provider adapter spoke directly to the upstream vendor's hosted API: its own `fetch`, its own translation between the vendor's wire format and the seam's `StreamChunk` vocabulary, an advisory model list, and vendor-specific request options. The second adapter, `@neo/llm-pi-ai`, reaches providers through the pi-ai library. The upstream project shipped both on purpose. A streaming vocabulary defined against one adapter risks taking that adapter's quirks as the contract, and the mistake stays hidden until a second provider arrives. Two implementations on deliberately different internals enforced one rule: anything the vocabulary cannot express for both is a bug in the vocabulary.

The first-party provider adapter was also the product's default route, and the Web client was built around it. A first-time user with no stored key met a first-run step that rendered the Models page's credential editor inline, and the Models page opened that provider's setup card in the same posture. The upstream reason for the step: without it, a first-time user whose default route had no credential landed on the empty conversation with no actionable explanation, and the Models page could repair that state only for a user who found it.

NEO points at a model the user configures. The commit that took that adapter out of the base bundle states the reason: NEO is local-first and reaches a user-configured, OpenAI-compatible endpoint through the catalog adapter, while the mounted first-party provider adapter made Settings → Models always show a provider row that could not be removed and that the local-first posture never needs. With that adapter out of the composition, the first-run step could never render, because its readiness check always answered that the adapter was absent, and only that adapter's curated whole-section profile could open the setup card.

## Decision

The first-party provider adapter is deleted with no replacement and no compatibility layer. It left in three steps:

- The base bundle stopped mounting it. `@neo/llm-pi-ai` is the one production adapter; the base bundle mounts it dormant, with no routes until the user's settings document supplies provider profiles, which is what the Models page writes.
- The Web client lost the first-run credential step, its readiness projection, the adapter-specific editor layout, the editor's credential-only mode, and the whole-section setup card.
- The package was deleted once every remaining dependent had moved: the examples, the Python SDK runtime, and the package end-to-end suites now declare an OpenAI-compatible route on the catalog adapter, selected by `LLM_BASE_URL` (default: a local server at `http://127.0.0.1:8080/v1`) and authenticated with `LLM_API_KEY`. The SDK JSON-RPC server no longer mounts that adapter as a fallback; `initialize` rejects a provider that no registered adapter serves.

In the base bundle the default model selection names a placeholder route that no adapter serves; the selection a user saves after configuring a provider overrides it. The examples and the Python SDK runtime declare a route of that id on the catalog adapter, and the replay adapter serves it in recorded suites. A turn sent to a route that no adapter serves fails with `NO_ADAPTER`, and the Web client's row for that failure points the user at Settings → Models.

The vendor's hosted API is still reachable like any other endpoint: as a hand-declared OpenAI-compatible route, or through the pi-ai catalog's own provider for that vendor. The catalog adapter withholds that catalog provider from the list of providers to add, through `UNOFFERED_CATALOG_PROVIDERS` in `packages/llm/llm-pi-ai/src/catalog.ts`. A profile that a settings document already stores under that id keeps its catalog defaults and its directory entry, so it stays editable and deletable.

The removal left no format of its own. A session log or settings document written while that adapter existed can still name its route or its settings namespace; those are ordinary strings to the current code, and nothing reads them by name.

### What remains

The `settings.onboarding` slot and its one-step-at-a-time ordering remain and are owned by the [welcome and onboarding decision](../feature/2026-07-30-versioned-gui-welcome-onboarding.md); the Models package registers one step in it, the versioned welcome notice, presented as the [shared-modal decision](../feature/2026-08-13-shared-modal-product-onboarding.md) describes.

The stream conventions the two adapters pinned are documented on `StreamChunk` in `packages/llm/llm/src/types.ts`: usage precedes the terminal finish, nothing follows it, and tool-call arguments stay raw JSON strings end to end. An adapter may throw or end with a failure finish; `LlmRuntime.stream()` exposes both as a terminal failure finish, under the [terminal-failure decision](../architecture/2026-07-29-terminal-llm-stream-failures.md). The seam's invariant companion (`packages/llm/llm/src/invariant.ts`) checks the chunk grammar on every provider stream wherever the invariant service is mounted.

The seam still carries what that adapter published and the catalog adapter does not. `LlmFailure` can hold a validated HTTP status, a `Retry-After` delay, and a provider request id; the [request-recovery decision](../architecture/2026-06-21-bounded-llm-request-recovery.md) states which of those the catalog adapter fills. Adapter-published capacity defaults are owned by the [max-token decision](../architecture/2026-07-30-adapter-owned-max-token-defaults.md).

## What the removed first-run step had settled

**A prompt must tell a missing credential from a missing adapter.** A browser can store a value for a credential reference that exists; it cannot mount a plugin. The step rendered only for a mounted, active adapter with a resolved, writable, unconfigured reference. An absent adapter, an inactive route, a failed join, a read-only deployment, or an unresolved capability completed the step without rendering, because the step could not repair those states; the Models page stayed the diagnostic surface.

**One join answers both the Models page and onboarding.** A single client store joined the provider directory, the redacted settings description, and the credential descriptors. A second store would have been a second interpretation of provider identity, settings paths, secret slots, and invalidation order.

**The prompt reuses the credential editor.** The step rendered the Models editor in a credential-only mode, so the secret draft, validation, write errors, and post-write refresh had one implementation. The key went to credential storage, never into provider settings, where a literal secret would enter the settings mutation path and a whole-section replacement could not safely reconstruct redacted values. The scenario that covered the step checked that the typed key reached neither the DOM, nor ARIA attributes, nor the browser console. "Configure later" ended the step for the current pass and recorded nothing.

**Usable means registered, not configurable.** After the step took over the screen for users who had configured a different provider, readiness was redefined: a provider is usable when its route is registered with the adapter registry and whatever credential its resolved profile names is stored. A profile that names no reference authenticates by the provider's own path and owes the page no key. Any usable provider ended onboarding. Requiring the route to be configurable through the page would have excluded routes a deployment mounts through `cordis.yml`.

**The prompt offers one route.** The step could offer a key field for exactly one route, the one that adapter owned. The upstream fix that generalized the readiness check noted that a step offering more than one route to configure would replace the prompt, not the readiness projection.

**Dismissal is viewing state.** Closing the setup card was component-local, like an open editor, and each card kind owned its close handler so that cancelling one card could not discard another's draft. A stored "do not ask" flag would have been a second fact about first-run state that could disagree with the join; storing the credential already ended the posture for good.

## Alternatives considered

**Keep that adapter mounted beside the catalog adapter.** This was the inherited state. The commit that ended it records the cost: a permanent provider row for a hosted API in a product that is local-first.

**Keep the package unmounted, as a second implementation of the seam.** This was the state between the base-bundle change and the deletion: examples, the SDK runtime, the SDK server's fallback, and the keyed suites still used it. Each was moved to the catalog adapter, the replay adapter, or the mock server, and the package was deleted when no dependent was left. The upstream decision had foreseen retiring one adapter once a conformance suite could stand in for the pair; no suite by that name exists. What stands in is narrower: the documented conventions, the runtime's failure normalization, the seam's stream-grammar invariant, and the catalog adapter's own tests.

**Offer the vendor through the catalog adapter instead.** The pi-ai catalog ships a provider for the vendor, and for a time the Models page offered it. It was then withheld from the offer, on the recorded ground that NEO carries no integration with that vendor, while stored profiles keep working.

**Leave the first-run step in place, inert.** This was the state between the first two changes. The commit that unmounted that adapter records that the step degraded cleanly: with the adapter absent it completed without rendering, and a first run landed on Settings → Models with the add-provider and custom-provider actions. The next change deleted the step, its readiness projection, and the setup card as dead code.

The removed designs had also decided the following.

**A single adapter, or a mock as the second one.** The upstream project rejected both when it chose the pair: a single adapter leaves the neutrality claim unverified, and a mock does not exercise a real provider's wire quirks. NEO now runs with one production adapter and accepts that; the replay adapter and the mock server are test doubles and are not a second production implementation.

**Derive onboarding readiness from the model catalog.** Rejected because it costs a listing round trip per provider on a page that already holds the join, and a provider whose listing fails transiently would reopen onboarding.

**Show the prompt when the adapter is absent, or give onboarding its own key form.** Rejected because the browser cannot mount a plugin, and because a second key form would duplicate the editor's secret handling.

**Only add a dismissal and leave the setup card opening by itself.** Rejected because it fixed the cancel button and nothing else: a user with a working provider would still have been handed that provider's form on every visit to the Models page.

## Consequences

No provider is configured out of the box. A new deployment has no model until the user adds a provider in Settings → Models, and no first-run step asks for a key.

One production adapter means the seam's neutrality is no longer validated continuously by a second, independently written implementation, and there is no second implementation to read as an example. The upstream record priced the pair at double the adapter maintenance and double the key-gated end-to-end maintenance; NEO no longer pays that. A quirk of the pi-ai library can now pass as the contract; the stream-grammar invariant and the documented conventions limit that, and they do not replace a second real wire.

The catalog adapter classifies failures from the error text its SDK renders. It does not publish the HTTP status, the `Retry-After` delay, or the provider request id, so retry policy cannot honor a provider's requested delay and a failure cannot be traced by request id.

Model ids are no longer forwarded unchecked. That adapter treated its model list as advisory and passed any id through; the catalog adapter refuses a model its route does not list, so every model must be declared in the route's profile or come from the installed catalog.

The vendor-specific request behavior is gone with the adapter: its thinking and reasoning-effort options, its own capacity defaults, its disabling of thinking for title requests, and the session and user headers it sent to the vendor.

Reintroducing a second production adapter requires a provider that the catalog adapter cannot serve, or a decision to pay for continuous neutrality validation again. Mounting one in the base bundle with a route of its own would bring back the permanent provider row that motivated the removal. A first-run step that offers a credential field requires a default route that some adapter owns.

## Verification

`packages/llm/` holds `llm`, `llm-pi-ai`, `llm-retry`, and `token-meter`. No workspace manifest depends on the deleted package, and `@neo/llm-pi-ai` is the only model adapter the base bundle mounts.

`packages/sdk/server/tests/server.spec.ts` pins that `initialize` rejects a provider no registered adapter serves and mounts none of its own. `examples/headless-agent/tests/headless.snapshot.ts` pins the `NO_ADAPTER` failure of a composition with no adapter. `packages/llm/llm-pi-ai/tests/catalog.spec.ts` pins both halves of the catalog exclusion: the provider is not offered, and a stored profile under its id is still listed. `packages/client/ui-settings-models/tests/apply.client.spec.ts` pins that the Models package registers exactly one `settings.onboarding` step, the welcome notice.

`packages/llm/llm-retry/tests/transport-recovery.spec.ts` drives the wire-level recovery cases through the catalog adapter over the mock server. Moving it changed two expectations: a clean partial end of stream is a retried transport truncation, and the non-retried case is a malformed stream payload.

The retired-name guard (`scripts/verify-retired-names.ts`) fails the build when a tracked file outside its allowlist spells the vendor's name. The allowlist's only entries under `packages/llm/` are the catalog exclusion and its test, and it has none under the Models client package.
