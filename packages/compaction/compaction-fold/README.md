# @neo/compaction-fold

Reversible inter-turn context folding — the pure core of ReFold (Phase 1). Given model-visible units in history order, it keeps the first occurrence of a repeated payload in full and replaces every later occurrence with a short stub that points back to it, without ever mutating durable content. It is a sibling of `@neo/compaction-tool-result-pruner` (model-free, replay-safe), but reversible and keyed on cross-turn payload identity rather than on the head and tail of one result. Decision record: [the ReFold Phase 1 Agent Note](../../../.agents/notes/implemented/feature/2026-12-21-refold-phase1-fold-core.md).

## Status

This package ships the folding algorithm only and is not mounted in any bundle. Enabling it in production is deferred to Phase 2 (see below), so it has no runtime effect until then.

## API

```ts
import { foldRepeated, resolveFoldConfig } from '@neo/compaction-fold'

const config = resolveFoldConfig({ minChars: 2048 })
const result = foldRepeated(units, config, unfolded)
```

`foldRepeated(units, config, unfolded?)` takes `FoldableUnit`s (each an `id` unique in the input, an optional non-empty content-identity `foldKey`, a code-point `chars` size, and a short `label`) and returns, per unit in order, whether it was folded, the stub text, the `canonicalId` of the earlier full copy it duplicates, and the net code points saved. The `unfolded` set is the reversibility seam: add an id and that unit comes back in full on the next pass. The function is pure, so folding and restoring are both just recomputation over the caller's data.

## Model Experience

### Folded-duplicate stub

#### What the model sees

A folded unit's payload is replaced by a single line that points to the full copy shown earlier in the history (the label is normalized to one line and bounded in length), so the model knows what was elided and where the full content still is:

```markdown
[folded: <label> — identical content shown earlier; <n> chars elided]
```

The first occurrence of each repeated payload is always kept in full. The stub names no id, because an id would change as more duplicates arrive and churn the prefix; an explicit, model-facing restore affordance is Phase 2 work.

#### Token effect

Each fold removes its payload's code points from the model-visible projection and adds one short stub line. Savings grow with the number and size of repeated payloads in a session (re-read files, re-run searches), and nothing is lost: durable content is untouched and a fold is reversible. A later occurrence is only folded when its stub would actually be smaller than the payload, and the reported saving is net of the stub.

#### KV Cache effect

Keeping the first occurrence in full leaves the request prefix up to it untouched; only the later, duplicate regions turn into stubs. The Phase 2 Service will still batch folds (not every step), for the same reason the pruner does.

## Known Limitations and Deferred Work

- **Pure core only** — this package decides *what* to fold; it does not read or write sessions. The cordis Service that maps surface nodes to units, applies the stubs as shadow replacements priced through `tokenMeter`, and wires an agent restore affordance is Phase 2.
- **Exact-identity folding** — units fold only when their `foldKey` matches exactly. Near-duplicate or semantically redundant content is out of scope; a later phase may add similarity keys.
- **Caller owns the key** — the quality of folding depends on how the caller derives `foldKey` (for example, hashing tool-result payloads). The core trusts the key it is given, and expects each `id` to be unique and each `foldKey` to be non-empty; a duplicate `id` or an empty key is the caller's error.
- **No restore affordance yet** — the stub tells the model the full copy is earlier in the history, but there is no model-facing command to re-expand a fold on demand. Phase 2 adds that and drives the `unfolded` set from it.
