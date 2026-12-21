# Agent Note: ReFold Phase 1 — reversible fold core

Status: implemented

## Problem

At 512K the context cost moved from "fit the window" to context rot plus KV memory plus prefill. NEO's only model-visible reduction today is `@neo/compaction-tool-result-pruner`, which truncates the head/tail of a single large tool result destructively (within the model view; durable content is kept). The 2026 SOTA for long-horizon agents (ReFold, arXiv 2610.07863) is *reversible* folding: keep the full history, show the model stubs for content a later turn already repeated, and restore on demand. That is a better fit for 512K than more aggressive truncation, and it is the recommendation ranked #1 in `docs/neo-mejoras-upstream-sota-2026-12.html`.

## Decision

Land ReFold as a phased feature. Phase 1 (this note) is the pure algorithm in a new `@neo/compaction-fold` package, deliberately decoupled from the session so it can be built and tested in isolation and carries zero production risk.

`foldRepeated(units, config, unfolded?)` groups `FoldableUnit`s by a caller-supplied content-identity `foldKey`, keeps the latest occurrence of each repeated payload in full, and replaces earlier occurrences with a one-line stub that names the superseding unit. Reversibility is structural, not stateful: the fold is a pure function of the units and an `unfolded` exception set, so restoring a unit is just recomputation with its id added to that set. Durable content is never touched here — the core only decides the model-visible projection. Only payloads at least `minChars` (default 2048) code points are folded.

The package follows the fork's sibling (`compaction-tool-result-pruner`) for structure — `config.ts`, `types.ts`, the core, an empty invariant companion — and carries the standard scaffolding so every gate passes. It is referenced in `tsconfig.host.json` for the build but is **not mounted in any bundle**: it has no runtime effect yet.

## Consequences

- The reversible folding algorithm exists and is fully unit-tested, with no risk to live sessions.
- Phase 2 (deferred, needs a design pass with the owner) wraps this core in a cordis Service that maps session surface nodes to `FoldableUnit`s (hashing tool-result payloads into `foldKey`), applies the stubs as shadow replacements priced through `tokenMeter`, batches folds across steps to protect the KV-cache prefix, and drives `unfolded` from an agent restore affordance — the same surface machinery the pruner already uses.
- Phase 3 integrates with `compaction-basic` so folding runs before LLM summarization and summarization only handles what folding cannot.
