/**
 * Reversible inter-turn context folding — ReFold Phase 1 (pure core).
 *
 * This package ships the pure folding algorithm only: it decides which
 * model-visible units to replace with a stub because an earlier identical unit
 * is already shown in full, reversibly and without touching durable content.
 * It is a sibling of `@neo/compaction-tool-result-pruner` (model-free,
 * replay-safe), but reversible and keyed on cross-turn payload identity rather
 * than on the head and tail of a single result.
 *
 * Phase 2 (deferred, by design) wraps this core in a cordis Service that maps
 * session surface nodes to {@link FoldableUnit}s, applies the stubs as shadow
 * replacements priced through `tokenMeter`, and drives `unfolded` from an
 * agent restore affordance — the same surface machinery the pruner uses. This
 * package is intentionally not mounted in any bundle yet.
 *
 * @module @neo/compaction-fold
 */

export { foldRepeated } from './fold.ts'
export {
  FOLD_MIN_CHARS_DEFAULT,
  LABEL_MAX_CHARS,
  codePointLength,
  sanitizeLabel,
  renderFoldStub,
  resolveFoldConfig,
} from './config.ts'
export type {
  FoldableUnit,
  FoldDecision,
  KeptUnit,
  FoldedUnit,
  FoldResult,
  FoldConfig,
  ResolvedFoldConfig,
} from './types.ts'
