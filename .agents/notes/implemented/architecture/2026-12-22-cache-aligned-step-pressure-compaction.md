# Agent Note: Cache-aligned step-pressure compaction

Status: implemented

## Problem

Measured over 104 production session logs (48,480 model steps, llama.cpp server, 262K to 1M windows), ordinary steps reuse the provider prefix cache almost completely: a median of 99.9% of prompt tokens come from the cache and the median time to first token is 2.4 s. Two step-pressure behaviors of `@neo/compaction-basic` did not.

The tool-result pruning pass stopped at the first replacement that put pressure back under the threshold. The surface crossed the threshold again a median of 2.5 steps later, and each crossing rewrote one more old result. A replacement makes the provider re-read the request from the rewritten node on, so the step after each pass had a median time to first token of 226.5 s (392.5 s at 512K, about 1,220 s at 1M) for a median saving of 6.8K characters. The 263 such steps cost 16.5 hours, and 465 of the 520 pruned results were summarized shortly afterwards anyway.

The summarization request replayed only the head span being summarized. A probe against the deployed server grew a 72K-token tool loop step by step and then sent three requests: the conversation cut 14 steps before its end plus an instruction reused 662 of 50,580 prompt tokens; the whole conversation plus the same instruction reused 73,925 and processed 15; the whole conversation with one early tool result rewritten reused 662. That server cannot truncate its state at an arbitrary position: it restores from a checkpoint. It keeps checkpoints at user-message starts and at the ends of recent requests, and a second probe placed the reach of the latter at about 8K tokens: a request diverging 6.3K tokens before the end of the conversation reused everything up to that point, one diverging 8.4K before the end reused 665 tokens, and a position 3.9K before the end where no request had ended was not reusable. The retained tail is far longer than that reach (83,886 tokens at a 512K window), so in a long tool loop the span-only request re-reads from the last user message. In one production session the summary call's uncached input was 65K to 300K tokens in five of six compactions; the sixth, whose span happened to cover the whole surface, read 379.

## Decision

Step-pressure pruning runs complete or not at all. `ToolResultPruner.previewSession()` sizes the pass without appending anything, and `compactIfNeeded` runs `pruneSession()` only when the pass alone would leave `pruneHeadroomRatio` of the context window (default `0.1`) free below the threshold; no summary follows. Otherwise the surface is summarized as it stands, which keeps the summarizer's input at full fidelity and the request aligned with the cache. The skipped pass still runs as the only reduction left when no range can be summarized, or when the first summary fails, the step was not cancelled, and the pass alone clears the threshold; the failure is reported either way. If a checkpoint leaves pressure above the threshold, the pruner runs over the retained surface before another summary is spent: the checkpoint already replaced the head of the request, so that pass adds no re-read of its own. Context-overflow recovery is unchanged and always prunes first.

The first step-pressure summarization request of an episode replays the retained tail between the summarized span and the instruction (`replayRetainedTail`, default `true`) whenever the routed conversation model writes the summary, the whole priced request, the instruction, and the `maxTokens` output cap fit the context window, and the surface ends with every tool call answered. The request then extends everything the provider last read. A later attempt follows a checkpoint that already rewrote the head, so it replays the span alone. The instruction gains one closing paragraph naming how many trailing messages stay verbatim; the checkpoint still covers the whole conversation. A summarizer that sent the retained messages reports `retainedSent`, and those nodes are then logged as `retainedSeqs` on `compaction/summary`, so the request stays reconstructable from the log and an override that condenses the span alone logs nothing extra. A summary request rejected for exceeding the context window is retried first over the same span without the tail, then over smaller prefixes as before.

Rejected alternatives:

- **A lower watermark with the early stop kept.** The oldest replacement already sets the re-read cost of the pass, so stopping early saves nothing and leaves less headroom.
- **Age masking on step pressure.** Its measured removable mass was a median of 5% to 9% of the surface, tool results being 20% to 30% of it, and it rewrites old nodes, so it costs the same full re-read. `PruneOptions.ageMask` stays a caller option with no production caller.
- **Mounting `@neo/compaction-fold`.** Exact-duplicate tool results of 2,048 characters or more had zero foldable mass in 922 of 927 pressure snapshots.
- **`retainTokens: 0`.** A span covering the whole surface also makes the request an exact extension, but it gives up the verbatim recent context the retained tail exists to keep.
- **Server flags.** KV shifting (`--cache-reuse`) is inert with a multimodal projector in the deployed build, and no flag adds checkpoints at tool-loop positions.

## Consequences

- At a 512K window a pressure episode costs one summary whose input is served from the cache, instead of several multi-minute re-reads followed by a summary that re-read 65K to 300K tokens.
- Verified end to end against the deployed server with the headless profile and the threshold lowered to 31K tokens. Before the change, every step past the threshold pruned one or two results and read about 20K of its 29K prompt tokens uncached. After it, the summary request read 4.7K of 32.5K prompt tokens uncached (the tool result that had just arrived plus the instruction) and logged `retainedSeqs`, and no result was pruned ahead of it. The uncached part of the request is whatever the conversation gained since the last routed request, plus the instruction.
- The checkpoint now describes the conversation through its last message, and the retained tail follows it verbatim. The instruction asks the summarizer not to copy long excerpts from the retained messages; some overlap between checkpoint and tail remains by design.
- The summarization request is larger by the retained tail. For a provider that bills cached input this is cached-rate input; `replayRetainedTail: false` restores the span-only request.
- A deployment whose tool results are few and very large still gets the model-free path: the pass runs whenever it alone restores the headroom.
- The `relieved` early stop of `pruneSession()` and `ageMask` remain public options without a production caller.
