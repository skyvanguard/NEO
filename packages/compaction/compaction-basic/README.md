# @neo/compaction-basic

English | [中文](README.zh.md)

The **basic compaction backend**: a `BasicCompactionEngine` implementing the `@neo/compaction` Service Definition with reusable `ctx.tokenMeter` pressure, token-budget retention, and summarization as a direct one-shot `ctx.llm.stream()` call that replays the conversation prefix to reuse the provider's KV cache (interceptable at `llm/stream`).

This package owns the Service Provider role of the compaction capability — see the [Service Definition package](../compaction/README.md) for its contract and the [capability-seam Agent Note](../../../.agents/notes/implemented/feature/2026-06-18-compaction-capability-seam.md) for the design.

## What it owns

This backend owns the compaction policy:

- **Measurement** — the singleton `ctx.tokenMeter` prices the latest canonical logged envelope and current surface at one consumed-log revision. Step-boundary pressure therefore includes the actual system prompt, tools, routing, assistant completion, tool results, buffered context, and steering.
- **Routed policy** — proactive pressure resolves capacity from the adapter that owns the latest durable provider/model route, then scales the default policy plus an optional exact-target override into concrete token budgets. Model discovery remains advisory and is not consulted.
- **Model-free pruning** — the optional [`ctx.toolResultPruner`](../compaction-tool-result-pruner/README.md) service rewrites oversized tool results. Every replacement makes the provider re-read the request from the rewritten node on, and the oldest over-budget result sets that cost for the whole pass, so on step pressure the pass runs complete or not at all: compact-basic first sizes it with `previewSession()` and runs it only when it alone would leave `pruneHeadroomRatio` of the context window free below the threshold, in which case no summary is needed. Otherwise the surface is summarized as it stands. The pass still runs as the only reduction left when no range can be summarized, or when the first summary fails, the step was not cancelled, and the pass alone clears the threshold. Canonical overflow always prunes before range selection. Below-pressure step checks never prune.
- **Retention** — compact the oldest whole surface units while preserving a recent tail and balanced tool-call/result cuts through the [`@neo/compaction` boundary helpers](../compaction/README.md#tool-pairing-boundaries). Turn boundaries do not protect old steps inside a runaway turn. An open indivisible tail declines until it closes. The optional pruner can repair an oversized closed tool unit when its text-bearing result is the removable bulk; indivisible non-tool units and non-prunable tool remainders remain out of scope.
- **Convergence** — retry head-checkpoint compaction up to `compactionRetries`; reject a summary that does not shrink its source, and throw if retries cannot return below threshold. When a checkpoint leaves pressure above the threshold, the optional pruner runs over the retained surface before another summary is spent: the checkpoint already replaced the head of the request, so that pass adds no re-read of its own.
- **Summarization** — a direct `llm/stream` call uses the configured provider/model pair and cap, falling back to the latest logged request target and then the agent target, without running the loop-only `agent/request` extension point. The call replays the conversation's own system prompt, tools, and shadowed-region messages verbatim, including image references, and appends the compaction instruction as the final user message, so it reuses the provider's warm prefix cache instead of invalidating it. On step pressure with `replayRetainedTail`, the first summary of a pressure episode also replays the retained tail between the region and the instruction whenever the routed conversation model writes the summary and the whole request and its output cap fit the context window: the request then extends everything the provider last read, which matters for a provider that can only resume its cache at or near the end of the previous request. A summarizer that sent the retained messages reports `retainedSent`, and those nodes are then recorded as `retainedSeqs` on `compaction/summary`. The selected adapter must resolve or explicitly reject those images. It sets `GenerateOptions.purpose` to `compaction`, which adapters may forward as request attribution without touching the model-visible body. Only returned text enters the checkpoint, excluding reasoning and tool calls that would leak private reasoning or create an orphaned call; image output fails with `UNSUPPORTED_CONTENT` rather than disappearing. The instruction ends its rules with a length budget (`checkpointWordBudget`), because each checkpoint is written with the previous one in front of it and otherwise absorbs it whole.
- **Framing** — the replacement user message marks established checkpoint context with `<compacted-summary>` tags. The raw summary remains on the `compaction/summary` event, and later automatic cycles merge the prior checkpoint.
- **Lifecycle** — all entry points share one bracket-first region transaction. It validates the range and live lock, appends `compaction/start` synchronously, prepares and awaits the summary, revalidates, appends `compaction/summary` plus the replacement, and makes exactly one closing attempt. Automatic and explicit-region calls require a numeric open-turn owner and whole-surface stability; the serial `agent/pre-step` listener checks pressure before request derivation, while canonical provider overflow enters through `agent/request-error` and authorizes retry only after durable surface progress. `compactNow()` reserves idle admission, uses `turn: null`, accepts append-only context outside its selected span, flushes every closed attempt, and releases admission in `finally`.
- **Overflow recovery** — provider-confirmed overflow needs no capacity metadata: it bypasses normal pressure and retention, prunes, then attempts one maximal balanced head reduction while leaving the newest indivisible unit. Retry is authorized whenever `surface.replaceGeneration` advances, including when pruning lands before later summary work throws. No replacement, an exhausted target-specific cap, cancellation, or an unknown/noncanonical error preserves the original provider failure.
- **Summary overflow** — when the summarization request itself fails with `CONTEXT_WINDOW_EXCEEDED`, a self-selected span (pressure, overflow recovery, and `compactNow()`) is summarized again inside the same bracket: first over the same span without the replayed retained tail, when one was sent, then over the first half of its tool-balanced units, rounding up, until a request fits or one unit remains. The token meter's estimate can undercount what the provider bills, so the region ceiling alone cannot guarantee a fitting request. The checkpoint replaces only the span actually summarized; the rest stays verbatim, and only the successful attempt is recorded on `compaction/summary`. An explicit `compactRegion()` range stays exact and reports the overflow, as do cancellation and a surface change during the failed request. Automatic compaction and `compactNow()` run the shared transaction directly rather than through `compactRegion()`, so overriding `compactRegion()` does not intercept them; `summarize()` remains the subclass hook.
- **Failure handling** — a live unmatched `compaction/start` is the durable lock. An unmatched marker before a newer `session/end-seed` is stale evidence from a prior lifecycle and does not block; one after that boundary reports `busy`. Summary and changed-span failures close with an error and leave the conversation surface untouched, though the attempt remains in the log. A failed close deliberately leaves a blocking orphan. Operational pressure failures warn and continue, while overflow-recovery failure preserves the original provider error only when no earlier replacement advanced the surface. Cancellation remains authoritative after cleanup and durability.
- **Repeated pressure failures** — step-boundary compaction counts, per agent and routed model, the consecutive steps whose summary transaction failed. After `maxPressureFailures` of them, or after one failure because the summary request still exceeds the context window once the span has been reduced to a single unit, it logs one warning and a pressured step stops requesting summaries. Such a step is handled as one whose summary failed, without spending the request: the model-free pass runs when it alone clears the threshold, and nothing else is rewritten. A compaction that commits through any entry point, including `compactNow()`, `compactRegion()`, and overflow recovery, or a change of the routed model resumes the requests. A step whose checkpoint committed and still left pressure at the threshold counts. A cancelled step and a failure before the transaction starts (model resolution, metering, a live compaction lock) do not, and a step that needs no summary neither counts nor ends the run: only a committed compaction shows that a summary can be written. The count is held in memory and starts over when the process restarts.

The protected `summarize()` method is the sole subclass hook. A template- or remote-summarizer subclass can override it while pressure, retention, cited source events, shrink validation, and shadowed-token accounting stay on `ctx.tokenMeter`. The hook returns the safe summary plus the complete provider output, call envelope, and usage when available (`{ summary, rawOutput?, llmStreamCall?, provider, model, maxTokens?, usage?, retainedSent? }`); an override that condenses `input.messages` alone leaves `retainedSent` unset, and one that also sends `input.retained` after them sets it; `llmStreamCall: true` means producing that result consumed exactly one call through this context's `ctx.llm.stream()` and requires complete `rawOutput`, while unmarked `rawOutput` does not identify the call path. The transaction preserves those fields on `compaction/summary`.

## Config (`BasicCompactionConfig`)

Every setting is optional. Top-level policy fields are defaults for every routed model; `modelPolicies` applies partial overrides to exact provider/model pairs. At pressure time, compaction-basic asks the owning LLM adapter for that route's context capacity and resolves absolute budgets. Unrecognized keys, duplicate targets, mutually exclusive retention forms, and a merged `retainRatio` that is not below `thresholdRatio` fail plugin load. An absolute `retainTokens` budget that is not below its scaled threshold fails on the first resolvable target because that comparison requires model capacity.

| Key | Required | Meaning |
|---|---|---|
| `thresholdRatio` | no (default `0.8`) | Compact at `floor(routedContextWindow × ratio)`. |
| `retainRatio` | no (default `0.16`) | Recent surface budget kept verbatim as a fraction of the routed context window; mutually exclusive with `retainTokens`. |
| `retainTokens` | no | Absolute recent surface budget kept verbatim; mutually exclusive with `retainRatio` and must be below the resolved threshold. |
| `summarizationProvider` | no (default `''`) | Set together with `summarizationModel`; an empty pair resolves the latest logged request target, then the `AgentOptions` pair. |
| `summarizationModel` | no (default `''`) | Set together with `summarizationProvider`; an empty pair resolves the latest logged request target, then the `AgentOptions` pair. |
| `maxTokens` | no (default `32768`) | Provider generation cap for the summarization call; may include reasoning tokens. |
| `compactionRetries` | no (default `1`) | Extra attempts after the first when pressure remains above threshold. |
| `maxOverflowRetries` | no (default `1`) | Maximum retries after canonical context-window overflow; `0` disables recovery only. |
| `maxPressureFailures` | no (default `3`) | Consecutive steps on one routed model whose summary request failed before steps stop requesting summaries; one failure because the summary request does not fit the context window stops them at once. A committed compaction or a change of the routed model resumes them. Positive integer. |
| `checkpointGuidance` | no (default `''`) | Deployment-specific preservation guidance, appended to the checkpoint instruction as its own paragraph so the summary keeps facts the generic template does not ask for. |
| `checkpointWordBudget` | no (default `4000`) | Words the checkpoint instruction asks the summary to stay within, a prior checkpoint included. Each of the four history sections is asked to stay within 15% of it; the standing-state sections, the entries of the rejected-approaches list, and `checkpointGuidance` facts are exempt. A request to the model, not a cut, so `maxTokens` stays the hard cap. `0` states no budget. |
| `pruneHeadroomRatio` | no (default `0.1`) | Fraction of the routed context window a step-pressure pruning pass must leave free below the threshold; a pass that would leave less is skipped and the surface is summarized instead. `0` accepts any pass that clears the threshold; a ratio at or above `thresholdRatio` never prunes ahead of a summary. |
| `replayRetainedTail` | no (default `true`) | On step pressure, replay the retained tail after the summarized span so the first summarization request extends everything the provider last read; skipped when another provider/model writes the summary, or when that request and `maxTokens` exceed the context window. |
| `modelPolicies` | no (default `[]`) | Exact `{ provider, model, ...partialPolicy }` overrides; matching uses both fields and does not depend on `listModels()`. |
| `auto` | no (default `true`) | Register step-boundary pressure and overflow-recovery listeners. Set `false` for manual-only. |

Every `modelPolicies` entry accepts the policy fields above except `auto` and `modelPolicies` itself. If an entry supplies either retention field, it replaces the default policy's retention choice; otherwise retention is inherited. Summarization provider/model remain a pair inside each entry.

An adapter may return no capacity for a valid dynamic route, and resolved capacity may expose an invalid absolute retention budget. Manual pressure checks then throw a target-specific configuration error; the automatic listener warns once for that exact target and continues with full history. Unrelated operational failures remain independently visible. Canonical provider overflow still attempts recovery because the provider has already established that compaction is necessary.

## Usage

`BasicCompactionEngine` requires `ctx.llm`, `ctx.tokenMeter`, and `ctx.sessions`. The composition below receives `ctx.llm` from its host and installs the other two services:

```ts
import type { Context } from '@neo/cordis'
import { BasicCompactionEngine } from '@neo/compaction-basic'
import SessionStore from '@neo/session'
import TokenMeter from '@neo/token-meter'

export const name = 'compaction-basic'
export const inject = ['llm']

export function apply(ctx: Context): void {
  ctx.plugin(SessionStore)
  ctx.plugin(TokenMeter)
  ctx.plugin(BasicCompactionEngine)
}
```

Loading the plugin registers `ctx.compaction`. Add [`@neo/compaction-tool-result-pruner`](../compaction-tool-result-pruner/README.md) as a sibling before this plugin to enable the optional model-free pass. With `auto: true` (the default) it compacts automatically under token pressure. The sibling [`@neo/command-compact`](../command-compact/README.md) calls `ctx.compaction.compactNow(...)`; programmatic callers may also use any seam operation directly.

For example, the same compact plugin can safely serve models with different capacities and one target-specific policy:

```yaml
- name: '@neo/compaction-basic'
  config:
    thresholdRatio: 0.8
    retainRatio: 0.16
    modelPolicies:
      - provider: local
        model: small-context
        thresholdRatio: 0.7
        retainTokens: 2048
```

## Model Experience

### Conversation history

#### What the model sees

After a successful step crosses the threshold, oversized tool results are rewritten when the optional pruner is loaded and that pass alone restores the configured headroom. Otherwise the next request receives the checkpoint preamble below, a blank line, `<compacted-summary>`, the data-dependent summary, and `</compacted-summary>`. Overflow recovery rebuilds the immediate retry from whatever replacement advanced the surface. A checkpoint replaces the selected older range and is followed by the retained recent units.

##### Conversation checkpoint preamble

```markdown
This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.
```

#### Token effect

Model-free pruning can avoid the auxiliary call entirely; when it cannot, the auxiliary call reads the surface in full and the summary replaces an older range. The replacement reduces future input history rather than appending a second copy. A summary remains until a later compaction replaces it, while an indivisible non-tool unit can still exceed the budget.

#### KV Cache effect

Replacing rather than append-only. Each checkpoint invalidates reuse from the first replaced history token; the unchanged request prefix before that range remains reusable.

### Auxiliary summarizer request

#### What the model sees

The summarization model receives the conversation replayed verbatim — the same system prompt, tool schemas, and messages the last routed request sent for the shadowed region — followed by one final user message: the compaction instruction below. Its last rule is the length budget, shown here at the default `checkpointWordBudget` of `4000` with the per-section cap of 15% that follows from it; a budget of `0` omits the rule. Configured `checkpointGuidance` comes next as its own paragraph: `Domain-specific preservation — in addition to every section above, fold the following facts into whichever sections fit best, keep them verbatim where exactness matters, and never drop them when merging a prior checkpoint or to meet the length budget:` and then the guidance text; without a budget the words `or to meet the length budget` are left out. When the retained tail is replayed, its messages sit between the shadowed region and the instruction, and the instruction ends with one more paragraph: `The most recent messages above (N in total) stay in the conversation verbatim, right after this checkpoint. Still fill in every section so the checkpoint is complete on its own, but do not copy long excerpts (code, file contents, command output) from those retained messages.` The conversation model never sees this private request or its reasoning; only returned text is stored.

##### Compaction instruction (final user message)

```markdown
You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.

Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.

## Primary Request and Intent
- [the user's original and evolving goals; quote verbatim where the exact wording matters]

## Constraints and Prohibitions
- [explicit limits the user set and anything they said NOT to do: forbidden actions, files or areas off-limits, tools or approaches ruled out, scope boundaries, and required ways of working. State each as a standing rule (e.g. "do not X"). A dropped "do not" silently changes the task, so never omit one when merging a prior checkpoint.]

## Key Technical Concepts
- [technologies, frameworks, patterns, and conventions in play]

## Files and Code
- [exact path: why it matters, key changes or snippets]

## Errors and Fixes
- [error: how it was resolved, plus any related user feedback]

## Rejected Approaches and Dead Ends
- [hypotheses, designs, or fixes that were tried and abandoned, and WHY they failed or were rejected, so the work does not circle back to them. "(none)" only if nothing was ruled out.]

## Plan and TODO State
- [the current plan or todo list, step by step, each marked done / in progress / pending, in the agreed order. Reproduce the latest agreed plan even if it first appeared earlier in the conversation; this recitation is what the resumed model works from.]

## Pending Jobs
- [explicitly requested work not yet completed]

## Current Work
- [precisely what was in progress at this checkpoint: the most recent decision that set the current direction AND the concrete actions already taken to carry it out. The decision and its follow-through must travel together, or the resumed model keeps the words and loses the course.]

## Next Step
- [the single next action, directly in line with the most recent request and the plan above, or "(none)"]

## Critical Context
- [decisions and their rationale, user preferences, open questions, and data needed to continue that no other section already captures]

Rules:
- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.
- Capture user feedback and explicit instructions faithfully, especially corrections, and preserve every constraint, prohibition, and rejected approach where the exact wording matters.
- Do NOT mention this summarization request or that the context was compacted.
- Output only the checkpoint text: do not call any tool or take any other action.
- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure. Never drop a constraint, prohibition, rejected approach, or plan item when merging — carry each forward unless it is demonstrably satisfied or the user retracted it.
- Length budget: about 4000 words for the whole checkpoint, and at most 600 words for any one of Key Technical Concepts, Files and Code, Errors and Fixes, and Critical Context. A prior checkpoint counts against the same budget: rewrite it, do not append to it. In those four sections keep only what the remaining work still depends on — one line per item, each resolved error folded into the lesson learned, and no item that only records how the work got here. Rejected Approaches and Dead Ends keeps every entry, each cut to one line. Never shorten Primary Request and Intent, Constraints and Prohibitions, Plan and TODO State, Pending Jobs, Current Work, or Next Step to make room.
```

#### Token effect

This is a separate model call: the replayed conversation prefix, the retained tail when it is replayed, and the fixed instruction as input, with `maxTokens`-capped output. Convergence retries can pay this cost more than once.

The output is also what the conversation carries from then on, and the next summarization request replays it. Without a length budget each checkpoint absorbs the previous one: over six compactions of one production session the summary went from 5,188 to 25,393 output tokens against a cap of 32,768. Rebuilding the request that wrote the sixth one — the fifth checkpoint and the 440 messages logged after it, 224K prompt tokens — the same model wrote 28,075 output tokens with no budget, and 16,098 and 15,172 in two runs with the default one.

#### KV Cache effect

The replayed system prompt, tools, and shadowed-region messages match the conversation's last routed request byte-for-byte, so the provider's warm prefix cache is reused up to the end of that request; only what the conversation gained since then, the trailing instruction, and the summary output are uncached. That holds for any provider when the retained tail is replayed, because the request then extends everything the provider last read. Without the tail the request stops before the end of the last one, and a provider that resumes only from the end of the previous request or from a saved checkpoint re-reads from its nearest checkpoint before the region's end. Routing the summarizer to a different provider/model, or compacting a non-head range, forgoes this reuse.

## Known Limitations and Deferred Work

- **Meter accuracy follows the fixed heuristic** — missing reusable provider usage falls back to character count plus structural overhead rather than exact tokenization.
- **Overflow classification is adapter-maintained** — provider wording can change; the pi-ai adapter normalizes currently recognized context-limit failures to `CONTEXT_WINDOW_EXCEEDED`.
- **Some indivisible-unit and envelope-only overflow remains outside surface compaction** — recovery cannot shrink system/tools/prefix, split an indivisible non-tool node, or repair a tool unit whose non-prunable remainder still exceeds the window. The optional pruner can shrink text-bearing tool-result bulk inside an otherwise indivisible pair.
- **The length budget is a request, not a cut** — nothing trims a checkpoint that overshoots. Measured on one production session, six rewrites of a long span against the default `4000` came out at 4,631 to 7,691 words, and the per-section figure was exceeded in every one of them. Over a short span of new conversation the rule did not condense a prior checkpoint that was already large: one of 12,232 words came back at 11,724. `maxTokens` remains the only hard limit.
- **`compactRegion` requires an open turn** — a manual call on a fully-closed session throws ("no open turn") rather than compacting.
- **Summarization failure preserves the latest durable surface** — before any replacement, the auto path logs a warning and proceeds with full over-budget history. If pruning already landed, a later summarization failure proceeds from that durable pruned surface. Once the summary request has failed on `maxPressureFailures` consecutive steps, steps stop requesting summaries and the history grows until overflow recovery or a manual compaction commits a checkpoint. A summary the `maxTokens` cap ended before any text, which hidden reasoning tokens can cause, follows the same rule; one cut after it produced text is kept and marked as cut short inside the checkpoint.
