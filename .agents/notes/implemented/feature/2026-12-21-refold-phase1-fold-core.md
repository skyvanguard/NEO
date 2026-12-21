# Agent Note: ReFold Phase 1 — reversible fold core

Status: implemented

## Problem

At 512K the context cost moved from "fit the window" to context rot plus KV memory plus prefill. NEO's model-visible reductions today are `@neo/compaction-basic` (LLM summarization under token pressure) and `@neo/compaction-tool-result-pruner`, which keeps the head and tail of a single large tool result and drops the middle (within the model view; durable content is kept). Neither is reversible per turn. The 2026 SOTA for long-horizon agents (ReFold, arXiv 2610.07863) is *reversible* folding: keep the full history, show the model stubs for content a later turn already repeated, and restore on demand. That is a better fit for 512K than more aggressive truncation; it is the #1-ranked item in the session's upstream+SOTA review (local report, not versioned in the repo).

## Decision

Land ReFold as a phased feature. Phase 1 (this note) is the pure algorithm in a new `@neo/compaction-fold` package, deliberately decoupled from the session so it can be built and tested in isolation and carries zero production risk.

`foldRepeated(units, config, unfolded?)` groups `FoldableUnit`s by a caller-supplied content-identity `foldKey`, keeps the **first** occurrence of each repeated payload in full, and replaces every later occurrence with a one-line stub pointing to that earlier full copy. Keeping the first (not the last) leaves the KV-cache prefix up to it untouched — only the later, duplicate regions change. The stub names no id (an id would churn as more duplicates arrive); a later occurrence is folded only when its stub is actually smaller than the payload, and the reported saving is net of the stub. Reversibility is structural, not stateful: the fold is a pure function of the units and an `unfolded` exception set, so restoring a unit is just recomputation with its id added to that set. Durable content is never touched here — the core only decides the model-visible projection. Only payloads at least `minChars` (default 2048) code points are folded.

The package follows the fork's sibling (`compaction-tool-result-pruner`) for structure — `config.ts`, `types.ts`, the core, an empty invariant companion — and carries the standard scaffolding so every gate passes. It is referenced in `tsconfig.host.json` for the build but is **not mounted in any bundle**: it has no runtime effect yet.

## Consequences

- The reversible folding algorithm exists and is fully unit-tested, with no risk to live sessions.
- Phase 2 (deferred, needs a design pass with the owner) wraps this core in a cordis Service that maps session surface nodes to `FoldableUnit`s (hashing tool-result payloads into `foldKey`), applies the stubs as shadow replacements priced through `tokenMeter`, batches folds across steps to protect the KV-cache prefix, and drives `unfolded` from an agent restore affordance — the same surface machinery the pruner already uses.
- Phase 3 integrates with `compaction-basic` so folding runs before LLM summarization and summarization only handles what folding cannot.
