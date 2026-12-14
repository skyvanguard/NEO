# Agent Note: Inbox input claimed for a step that never started returns to the inbox

Status: implemented

## Problem

The loop claims inbox messages before it assembles the system prompt and runs the `agent/pre-step` waterfall, and a claimed batch reaches the conversation only when it is appended as `user/message` events after `step/start`. Under the [claimed pre-step lifecycle](../architecture/2026-07-31-claimed-pre-step-inbox-lifecycle.md) a claim was a one-way removal, so three paths that end a turn between the claim and `step/start` lost the batch:

- A stop that keeps the queue, `cancel(cause, { keepInbox: true })`, during pre-step. The Web stop button sends this cancel, so stopping a turn that was still preparing its first step deleted the prompt it was about to run.
- A throw from `systemPrompt.assemble()` or from an `agent/pre-step` listener, or a `step/start` append that the session refused.
- A process exit between the claim and `step/start`. The load repair closed the open turn as `interrupted`, and resume did nothing with the batch that turn had claimed.

In each case the log held the deletion splices of the claim and no later event carried the messages, so the input was gone from the queue and absent from the conversation.

## Decision

A claim is settled when its `step/start` is recorded, and a batch whose step never starts goes back to the inbox. This partly changes the claimed pre-step lifecycle: rejection and an empty decision still consume the batch, while cancellation that keeps the inbox and failure no longer do. The fix follows upstream `da3ba0f245` and belongs to the [second batch of upstream ports](2026-12-14-upstream-reliability-ports-batch-2.md). `packages/core/agent-loop/src/unopened-claim.ts` owns the recorded batch, the return, and the log fold.

### The loop records the batch it is about to claim

Immediately before `inbox.claim()`, `proposedClaim` copies what the claim removes from each pending list, all `next-step` messages and at a turn boundary the first `next-turn` message, into the `unopened` field of the loop's `running` phase. Reading before the claim keeps a claim that fails between its two removals returnable. Recording `step/start` clears the field. `cancel()` without `keepInbox` clears it together with the inbox, so cleared work includes the batch already claimed. A rejection, an empty decision, and a normal turn close consume the batch as before, because every turn exit clears the field.

### A turn that fails or stops before `step/start` returns the batch

The `catch` of `turn()` calls `returnClaim` before `turn/end` is recorded. Each message goes back to the head of the list it left, `next-step` or `next-turn`, in its original order. The return uses ordinary insertion splices: it records `agent/inbox/spliced`, emits `agent/inbox/inserted` per message, and adds no event type. A message that is already pending again, because a listener requeued it, is skipped, so the return cannot break the uniqueness of pending message identities. The return does not wake the driver; the next wake claims the returned input first.

If the session refuses the return, the loop reports that failure through `agent/error` after the turn's own failure, and `turn/end` still records the turn's own ending. A stopped turn reports only the refused return, because a cancellation is not reported as an error.

### Resume restores the claim of an interrupted turn

`interruptedClaim(session)` folds the session's own events. A removal splice without an `outcome` is a claim; `turn/start`, `step/start`, and every `turn/end` other than `interrupted` settle it; a message inserted again is pending and no longer claimed. The claim resets at each `turn/start`, so the fold yields a batch only when the most recent turn was closed as `interrupted` with no `step/start`, which only the load repair records. Resume inserts that batch through `returnClaim` after the session is announced, so persistence records the insertions, and before `agent/created` exposes the queue. The restore is idempotent, because the recorded insertions settle the claim in the next fold. The fold skips the seeded prefix of a fork, so a fork never restores its parent's claim. If the session refuses an insertion, the loop logs a warning and the session still opens.

### The goal driver withdraws its returned rounds

`goal-round-driver` owns the synthetic goal-round messages. It records the ids of the goal rounds the loop claims and clears that set at each idle checkpoint and session start. A goal round inserted again under one of those ids, or inserted before `agent/created` announced the agent, came back unrun and is not a live reservation, because a reservation always queues a fresh message. The driver removes it from the inbox as an ordinary canceled removal and logs a warning if the removal fails.

### Differences from upstream

- The recorded batch lives in the loop's `running` phase and the resume fold is a function over the log. Upstream keeps both in the `Inbox` projection and adds return methods to it; changing the public surface of `Inbox` here would change the generated API catalog.
- Each message returns to the list it left. Upstream returns the whole batch to the head of `next-turn`.
- The goal driver withdraws its returned rounds. Upstream leaves them queued for a later turn to reject.
- A refused return is reported through `agent/error` in addition to the turn's own failure.
- The restore on resume is best-effort: a refused insertion is logged and does not keep the session from opening.

## Alternatives considered

**Limit the number of returns per message.** Rejected: it keeps parity with upstream, the queued prompt is visible and removable in the Web queue, and there is no automatic retry to bound because the return does not wake the driver.

**Return the batch only on a stop and let a failure consume it.** Rejected: a transient failure in prompt assembly or in a listener would still delete the prompt.

**Return the batch to the tail of the queue.** Rejected: input sent later would run before the input it followed, which reorders the conversation.

**Keep the claim state in `Inbox`, as upstream does.** Rejected: it changes the public surface of `Inbox` and the catalog generated from it for state that only the loop reads.

## Consequences

A prompt that a stop, a failure, or a process exit caught before its step started is still in the queue afterward. The cost is that a message whose pre-step fails on every wake stays at the head of its list until the cause is fixed or the message is removed, and it runs ahead of everything queued behind it. ACP has no method that removes a queued message, so there a returned prompt runs when the next prompt wakes the driver, before that prompt. `agent/pre-step` listeners, including prompt-submit hooks, run again for a returned message. Input returned to a subagent stays parked in its inbox until something wakes that subagent.

Three windows stay open. A failure between `step/start` and the `user/message` appends, or a stored log that ends at `step/start`, still loses the batch. An orderly shutdown during pre-step loses it, because the `disposed` cancel clears pending work by design. A cancel that clears the inbox followed by a process exit before `turn/end` leaves no record that the batch was dropped, so resume restores it.

The resume fold applies to logs written before this change: a stored session whose last turn was interrupted before its step started gets that prompt back in its queue the first time this build resumes it.

`packages/core/agent-loop/tests/unopened-claim.spec.ts` pins the return on each path, the per-list placement, the clearing cancel, the refused return, the absence of a self-wake, and the restore across a process exit including the fork and the two-interrupted-turns cases. `packages/goal/goal-round-driver/tests/goal-round-driver.spec.ts` pins the withdrawal of returned rounds.
