# Agent Note: Progress-updates guidance port

Status: implemented

## Problem

NEO is used for long, multi-step autonomous work (coding, pentest, research). Without an explicit instruction, the agent tends to work silently across many tool calls and only speak at the end, so the user cannot follow along or interrupt early. Upstream deepseek-harness added a `progress-updates` context plugin (commit `4ed4fe5b48`) for exactly this, but the fork shares no merge-base with upstream and its system-prompt API diverged, so the feature has to be reimplemented by hand.

## Decision

Add `@neo/progress-updates`: a minimal cordis plugin that registers one static system-prompt section (`behavior:progress-updates`) asking the agent to send a 1–2 sentence update before starting and at natural checkpoints. The guidance text is copied verbatim from upstream.

Two adaptations to the fork:

- Upstream resolves the section order through a named registry (`ctx.systemPrompt.getSectionOrder('BEHAVIOR_PROGRESS_UPDATES')`), which the fork does not have. The fork's `section()` takes a literal numeric `order`, so the section is pinned at `195` — the behavior band just after tool guidance (100–199) and beside `ui:deliverable-file-references` (190), chosen distinct from `200` (`mcp-resource-servers`) so neither depends on registration order.
- Upstream mounts the plugin per user-facing preset (Standard, SDK default) and disables it on the SDK host. The fork mounts it once in the `@neo/base` bundle roster, so every profile layering over the base — including Web, which is how NEO is deployed (`neo web`) — loads it. The trade-off (in-process subagents and headless runs also receive the static line) is recorded as deferred work in the package README; the cost is one cached system-prompt line, not a per-turn injection.

The package carries the fork-standard scaffolding: an empty `./invariant` companion (no mutable state to guard), a plugin spec that proves the section registers on mount and disappears on dispose, and the `tsconfig`/bundle/`tsconfig.host.json` wiring.

## Consequences

- Every Web session (and any base-layered profile) now carries the progress-reporting guidance. Because the text is a constant at a fixed order, it is part of the stable prompt prefix and does not invalidate the KV-cache.
- Deployment to kryon and the notebook needs `git pull` + `pnpm run build:lib` + a service restart, since both run from the build rather than from source.
- If subagent/headless scoping becomes worthwhile, the mount can move to a user-facing surface or gain a scope without changing the plugin itself.
