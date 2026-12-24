# Agent Note: Adapter-owned max-token defaults

Status: implemented

English | [中文](2026-07-30-adapter-owned-max-token-defaults.zh.md)

## Problem

An LLM adapter could serialize an explicit `GenerateOptions.maxTokens`, but its Cordis configuration could not establish a reconstructable conversation default. Applying a fallback only inside provider serialization would make the wire request differ from the durable `request/header`; putting every provider's default in Agent Loop would instead transfer deployment and model policy into the provider-neutral driver.

## Decision

`LlmResolvedModelInfo.defaultMaxTokens` carries an optional adapter-configured per-request output cap for one exact provider/model route. `LlmRuntime` validates it as a positive safe integer and materializes it into `LlmCallConfig.maxTokens` only when the caller omitted a value. A prepared call identifies materialized `maxTokens` and `reasoningEffort` fields as adapter defaults; explicit request or Agent options remain unmarked and therefore win without clamping.

The agent loop continues to prepare calls before logging `request/header`, so the effective config and markers for fields supplied by adapter defaults become durable request facts before dispatch. Before the next `agent/request` waterfall, the loop removes marked fields from the proposal; exact-model resolution then materializes the current route's defaults again. A provider/model switch therefore cannot mistake a previous adapter's default for an explicit override, while explicit conversation values persist. Direct `LlmRuntime.stream()` calls resolve the same default at the final adapter boundary. The field is a request default rather than a hard model output limit; adapters that preserve provider-owned defaults omit it.

`@neo/llm-pi-ai`, the one production adapter, publishes `defaultMaxTokens` only for a model whose profile entry states `maxTokens`. A capacity inherited from the installed catalog, or from the route's `defaultMaxTokens` fallback, sizes the model and never becomes a request cap; the [declared-provider catalog decision](2026-08-03-pi-ai-declared-provider-catalog.md) owns that distinction.

The first adapter to publish a default was the first-party provider adapter (since removed): 256,000 tokens for every model it served. That default ended with [that adapter's removal](../simplification/2026-10-13-remove-first-party-provider-adapter.md).

## Alternatives considered

**Apply the default only in the adapter's serialization.** Rejected because the provider wire would contain a model-visible value absent from the durable request header.

**Set `AgentOptions.maxTokens` in every shipped application.** Rejected because applications would duplicate adapter deployment policy, direct LLM calls would behave differently, and selecting another provider would retain the previous adapter's cap.

**Represent the adapter's value as a hard per-model maximum.** Rejected because the configured value is the desired request budget, not evidence that every configured endpoint rejects larger outputs. Explicit callers remain authoritative.

**Leave the provider default in control.** Rejected at the time for that adapter, whose deployment required a stable 256,000-token conversation budget across compatible endpoints. The catalog adapter passes no cap unless a profile states one, which leaves the default to the provider SDK and the provider.

## Consequences

A model whose profile entry states `maxTokens` sends that cap by default, and the session request header records both the value and that the adapter supplied it. Per-agent and per-request values override it. Changing the route rematerializes the new exact route's default instead of carrying the previous route's derived value forward. A route that states no cap passes none to the provider SDK, and an adapter publishes `defaultMaxTokens` only when it intends to.

A large configured cap reserves that much of the context on endpoints that pre-allocate requested output. A deployment whose gateway or model supports a smaller budget must state a smaller `maxTokens`; the explicit configuration is preferable to an undocumented provider fallback.
