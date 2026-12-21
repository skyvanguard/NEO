# @neo/progress-updates

Durable guidance that asks the agent to report brief progress during multi-step work: a 1–2 sentence note, before it starts and at natural checkpoints, of what it just found or finished and what it is doing next. Ported by hand from upstream deepseek-harness (commit `4ed4fe5b48`); the fork's `@neo/system-prompt` takes a literal numeric `order` rather than upstream's named-order registry. Decision record: [the progress-updates Agent Note](../../../.agents/notes/implemented/feature/2026-12-21-progress-updates-port.md).

## Config

```yaml
- id: progress-updates
  name: '@neo/progress-updates'
```

The plugin takes no configuration. It injects one static system-prompt section named `behavior:progress-updates` at order `195`, in the behavior band just after the tool-guidance band (100–199) and beside the response-format guidance (`ui:deliverable-file-references` at 190). It is mounted in the `@neo/base` bundle roster (`packages/bundle/base/cordis.patch.yml`), so every profile that layers over the base — including Web — loads it.

## Model Experience

### Progress-reporting behavior

#### What the model sees

One fixed guidance section is concatenated into the system prompt. Its text never varies per request:

```markdown
Send the user a 1–2 sentence update before starting and at natural checkpoints so they can follow along. Say what you just found or finished, and what you're doing next.
```

#### Token effect

A single short, static section. It costs a fixed number of input tokens once per assembly and adds nothing per turn.

#### KV Cache effect

The text is a constant registered at a fixed order, so it is part of the stable prompt prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **Static guidance only** — the plugin states a behavior; it does not detect checkpoints, emit the updates itself, or verify the agent complied.
- **Process-wide scope** — the section is registered without a scope, so every agent in the mounting process sees it, including in-process subagents that report to a parent rather than to a live user. The cost is one cached system-prompt line, not a per-turn injection. Scoping it to user-facing surfaces (as upstream does, mounting it per preset) is deferred until section scoping is worth the extra wiring.
- **Position differs from upstream** — upstream places the section early (before its plan-policy guidance); here it sits after the tool-guidance band. The behavior is equivalent; only the surrounding order differs.
