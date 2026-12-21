# @neo/compaction-fold

Reversible inter-turn context folding — the pure core of ReFold (Phase 1). Given model-visible units in history order, it replaces every earlier occurrence of a repeated payload with a short stub and keeps the latest occurrence in full, without ever mutating durable content. It is a sibling of `@neo/compaction-tool-result-pruner` (model-free, replay-safe), but reversible and keyed on cross-turn payload identity rather than on the head/tail of one result. Decision record: [the ReFold Phase 1 Agent Note](../../../.agents/notes/implemented/feature/2026-12-21-refold-phase1-fold-core.md).

## Status

This package ships the folding algorithm only and is not mounted in any bundle. Enabling it in production is deferred to Phase 2 (see below), so it has no runtime effect until then.

## API

```ts
import { foldRepeated, resolveFoldConfig } from '@neo/compaction-fold'

const config = resolveFoldConfig({ minChars: 2048 })
const result = foldRepeated(units, config, unfolded)
```

`foldRepeated(units, config, unfolded?)` takes `FoldableUnit`s (each an `id`, an optional content-identity `foldKey`, a code-point `chars` size, and a short `label`) and returns, per unit in order, whether it was folded, the stub text, the id that supersedes it, and the code points saved. The `unfolded` set is the reversibility seam: add an id and that unit comes back in full on the next pass. The function is pure, so folding and restoring are both just recomputation over the caller's data.

## Model Experience

### Folded-duplicate stub

#### What the model sees

A folded unit's payload is replaced by a single line that names the later identical unit, so the model knows what was elided and can ask for it back:

```markdown
[folded: <label> — identical to a later occurrence (<id>); <n> chars elided, restore to expand]
```

The latest occurrence of each repeated payload is always kept in full.

#### Token effect

Each fold removes its payload's code points from the model-visible projection and adds one short stub line. Savings grow with the number and size of repeated payloads in a session (re-read files, re-run searches), and nothing is lost: durable content is untouched and a fold is reversible.

#### KV Cache effect

Folding rewrites part of the projection, so the request prefix changes from the first folded unit onward; the Phase 2 Service will batch folds (not every step) for the same reason the pruner does.

## Known Limitations and Deferred Work

- **Pure core only** — this package decides *what* to fold; it does not read or write sessions. The cordis Service that maps surface nodes to units, applies the stubs as shadow replacements priced through `tokenMeter`, and wires an agent restore affordance is Phase 2.
- **Exact-identity folding** — units fold only when their `foldKey` matches exactly. Near-duplicate or semantically redundant content is out of scope; a later phase may add similarity keys.
- **Caller owns the key** — the quality of folding depends on how the caller derives `foldKey` (for example, hashing tool-result payloads). The core trusts the key it is given.
- **Gross savings metric** — `charsSaved` counts the elided payload, not the net of the small stub it adds.
