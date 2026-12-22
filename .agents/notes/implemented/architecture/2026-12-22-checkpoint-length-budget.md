# Agent Note: Checkpoint length budget

Status: implemented

## Problem

Every head compaction of `@neo/compaction-basic` is written with the previous checkpoint replayed in front of it, and the instruction asked the model to merge that checkpoint, never to bound the result. Each summary therefore absorbed the last one. In one production session at a 512K window the summary's output grew over six compactions from 5,188 to 8,093, 13,319, 16,732, 21,156, and 25,393 tokens, against a `maxTokens` cap of 32,768, and its text from 15,881 to 77,274 characters. Two sections carried the growth: "Errors and Fixes" went from 3,644 to 32,472 characters and "Key Technical Concepts" from 2,250 to 20,513, while the standing-state sections stayed small. At that rate the eighth compaction reaches the cap, where the checkpoint is kept cut short and the sections written last — current work and next step — are the ones lost. Since cache-aligned compaction made reading the conversation cheap, writing this summary is also the dominant cost of a compaction.

## Decision

The instruction ends its rule list with a length budget, configured as `checkpointWordBudget` (words, default `4000`, `0` states none, overridable per exact model like every policy field). The rule gives a total and a figure of 15% of it for each of four history sections (Key Technical Concepts, Files and Code, Errors and Fixes, Critical Context), and says that a prior checkpoint counts against the same budget and is to be rewritten rather than appended to. Two things never give way. The standing state — Primary Request and Intent, Constraints and Prohibitions, Plan and TODO State, Pending Jobs, Current Work, Next Step — is not shortened to make room. Rejected Approaches and Dead Ends keeps every entry, each cut to one line: the template already forbids dropping a rejected approach when merging, and a budget that thinned that list would send a resumed model back into a dead end. Configured `checkpointGuidance` says the same of its own facts, by adding "or to meet the length budget" to its "never drop them" clause.

The 15% is part of the rule's wording, not a second setting. The standing state is exempt, so the budget is what scales how much history survives, and the model exceeded the per-section figure in every measured run, so a separate setting for it would promise a precision the rule does not have.

### Measurements

All runs rebuild a summarization request of that session from its log and send it to the deployed model server (sampling temperature 1.0), with one instruction variant as the final message. "The cap" is the 32,768-token output cap; output tokens include reasoning.

At the size of a real compaction — the fifth checkpoint (9,456 words) and the 440 messages logged between it and the sixth, 224K prompt tokens:

- No budget, one run: 11,394 words, 28,075 output tokens (86% of the cap). The checkpoint production actually wrote at that point had 10,724 words and 25,393 tokens, so the rebuilt request behaves like the real one.
- The rule as shipped, two runs: 5,837 and 6,119 words; 16,098 and 15,172 output tokens (49% and 46% of the cap). "Errors and Fixes" took 703 and 873 words against 4,552 with no budget, and "Key Technical Concepts" 1,690 and 2,222 against 2,982.

At a smaller size — the sixth checkpoint (10,724 words) and the first 38 messages logged after it, 64K prompt tokens:

- No budget, one run: 11,707 words, 26,424 output tokens (81% of the cap).
- The rule as shipped, four runs: 4,631, 5,480, 5,569, and 7,691 words; 12,640 to 19,023 output tokens (39% to 58% of the cap).
- An earlier wording that also capped the rejected-approaches section, three runs: 4,729, 6,744, and 7,450 words. With 2,500 stated instead of 4,000, one run: 3,077 words.
- A total with no per-section figure, one run each: 7,210 words with 4,000 stated, 6,888 with 2,500 stated.

Runs of one wording differ from each other as much as the wordings do. What the measurements establish is that a budget rule roughly halves the rewrite of a long span; they do not establish that one phrasing beats another. The per-section figures were kept because every result under 6,000 words came from a wording that had them, and because they name the sections that grew. The figure of 600 words per section was exceeded in every run.

Over a short span the rule does not bring down a checkpoint that is already large. Rewriting a checkpoint over the 24 messages that came next, which hold a seventh of the text of the 38 before them, the shipped rule turned 5,569 words into 6,280, 7,210 into 7,718, and 12,232 into 11,724 (30,256 output tokens, 92% of the cap). Earlier wordings did the same in most runs (12,232 into 11,597 and into 7,253; 7,210 into 7,792 and into 7,503). A variant that also stated the prior checkpoint's length and asked for a shorter one did no better (12,232 into 12,226 and into 11,994; 7,210 into 7,069 and into 7,837), so that sentence was dropped, and with it the code that measured the prior checkpoint.

In the twelve budgeted runs compared section by section, all eleven sections were present. In the six long-span runs of the shipped rule, Constraints and Prohibitions had 8 to 11 bullets against 10 with no budget, and Rejected Approaches and Dead Ends 12 to 15 entries against 13 and 14. In the four smaller ones the fewer constraint bullets came from merging: each prohibition searched for (no claim of a proof, unchanged challenge statements, the other agent's research lines, the remote branches, the PATH prefix) was present in all four. Which items the model files under rejected approaches differs from run to run with or without a budget, so the count does not show whether an entry was lost.

Rejected: trimming or re-summarizing a checkpoint that overshoots. A mechanical cut cannot tell history from state, and a second model pass doubles the dominant cost of a compaction to enforce a figure that only needs to hold roughly.

## Consequences

- A head compaction that condenses a long span — the pressure case — writes a checkpoint about half the size of one that absorbed the last: 46% to 49% of the output cap where the same request took 86%. Most of the cut comes out of "Errors and Fixes" and "Key Technical Concepts". The largest request measured had 224K prompt tokens; one that fills a 512K window was not measured.
- The budget is a request. Six long-span rewrites at the default came out between 1.2 and 1.9 times the stated figure, and a rewrite over a short span carried a large checkpoint forward almost whole. A manual compaction of a short range, or an overflow retry that shrank its span, can therefore still write a checkpoint near the cap. `maxTokens` stays the only hard limit, and a checkpoint that reaches it is still kept cut short with its notice.
- A resumed model carries less history: resolved errors and settled concepts are condensed or gone, which is the point of the rule and also its cost. A deployment whose sessions depend on a large body of accumulated findings can raise the budget, set `0` for one exact model, or name those facts in `checkpointGuidance`, which the rule exempts.
- The instruction is longer by the one rule, 145 tokens on the deployed model, on every summarization request and in the estimate that decides whether the retained tail fits in the request.
- Whether the checkpoint stops climbing in production is read from the session logs: each `compaction/summary` records the summary's output tokens and the cap it ran under.
