# Agent Note: Second batch of upstream fixes ported by hand

Status: implemented

## Problem

The fork shares no commit with upstream deepseek-harness, so every upstream fix is reimplemented against the fork's code; the [first batch](2026-11-28-upstream-reliability-ports.md) records why. A triage of the upstream commits up to `bb6cdc3826` (2026-12-12) found eight more defects that exist in this fork:

- A tool call whose streamed argument text was cut short or malformed reached its tool with whatever prefix pi-ai's truncating parser accepted: a shorter command, a missing field.
- A tool body or wrapper that rethrew the aborted signal's reason, a cancellation cause without a message, produced the tool result `[object Object]`.
- `grep` and `glob` treated every ripgrep exit 2 as a failed search and discarded the results ripgrep had printed, so one unreadable directory hid every match in the rest of the tree.
- A call that named its own effective sandbox mode, or a weaker one, in `sandbox_permissions` failed as "not strictly wider".
- The repeat reminder counted polls of a background job and questions to the user as repeats, and a bookkeeping call between two repeats reset the chain and hid a real loop.
- A child run that ended on a provider failure or a user stop reported only its stop reason, so the delegating model could not tell a rate limit from a context overflow.
- Every property access through a Cordis context proxy constructed an `Error` to capture a stack that almost no access uses.
- The persistent terminal re-split and re-measured its whole retained scrollback on every output chunk, so the cost of a chunk grew with the 4 MiB window.

The ninth fix of the batch, the return of claimed inbox input, changes the loop's inbox lifecycle and has [its own note](2026-12-14-inbox-returns-claims-for-an-unopened-step.md).

## Decision

Each fix is reimplemented in its owning package, one commit per fix, and the commit message names the upstream commit.

### A response with incomplete tool-call arguments fails and is retried

`toStreamChunks` in `@neo/llm-pi-ai` keeps the concatenated `toolcall_delta` text of each call and judges it at `toolcall_end` with pi-ai's non-truncating parse. Text that is not one complete JSON object ends the attempt with an error finish whose code is the new `INVALID_TOOL_ARGUMENTS_CODE` from `@neo/llm`; the finish carries no replay state, and no tool of that response runs. The code is in `DEFAULT_RETRYABLE_CODES`, so the request is sampled again. Blank streamed text keeps pi-ai's arguments, because it is a call without arguments or a provider that sends arguments without deltas. Arguments that differ from the truncating parse of the streamed text came from a provider path that replaced them, and are kept. A max-tokens cut keeps its own finish reason (upstream 50669559f5).

### An abort without a message is an aborted result

`ToolRuntime` maps a thrown value that is the aborted signal's own reason, and is an object without a string `message`, to the canonical `ABORTED` result, or to `ABORTED_BEFORE_DISPATCH` when the body never started. Every other thrown value keeps its message and identity (upstream 8eacb684a5).

### A search that ripgrep ran in part keeps its results

`runRipgrep` returns the exit status and the stderr excerpt without judging them, and `classifySearchRun` reads them against the results the caller parsed. Exit 2 with results is a partial search: the results stand, the diagnostics and a closing note state that some results may be missing, and the result value carries `incomplete`. The note ends the text so that a head-and-tail output budget keeps it. Exit 2 without results stays `SEARCH_FAILED`, or `SEARCH_INVALID_PATTERN` when ripgrep rejected the pattern. A run that printed results is never a rejected pattern, because ripgrep compiles the pattern before it searches (upstream 5f3dc8397e).

### A sandbox request that does not widen is a no-op

`approveEscalation` returns the call's effective mode unchanged when the requested mode equals it or is weaker on the `WIDER_MODES` ladder. That branch needs no approval service and no agent, and it returns the effective mode itself, so it grants nothing and never narrows a call. A strictly wider target still resolves the approval channel, and a pair in which either side is not a sandbox mode still throws (upstream 2cc4d25bba and b0ece668f9).

### Waits end the repeat chain and bookkeeping is transparent to it

`@neo/repeat-tool-reminder` gains `restartCountAfter`: a successful call that matches one of its patterns deletes the agent's chain without counting, and a failed or denied one counts like any other call. The base bundle lists `job_output` and `ask_user_question` there, and lists `todo_write` and `update_goal` under `exclude`, which neither counts nor resets. Upstream 3a0d5f0d0b lists the same tools together with `wait_agent` and `team_task_update`, which this fork does not ship.

### A failed child run says why

`SubagentResult` gains an optional `diagnostic`. `endingDiagnostic` in `@neo/subagent` builds it from the accounting turn's ending: the failure code, any HTTP status, and the failure message on one line for an error, or a fixed sentence for a stop the user requested. The text loses its control characters and is limited to `ENDING_DIAGNOSTIC_MAX_CHARS`. The in-process driver fills the field, the continuation path keeps it, the `subagent` tool prints it in the result the parent model reads, and the generated Cordis API catalog in `@neo/tool-cordis` declares it. Upstream 3dfc4d53e5 reports the code and the status only; this fork adds the message.

### The context proxy builds its access error on failure

The `get` and `set` traps of the vendored `cordis/src/reflect.ts` pass a stack-less placeholder that inherits `Error.prototype` and construct the native `Error`, with the caller's stack, only when an access throws it. `vendor/README.md` records the modification, and `scripts/cordis-access-error.spec.ts` pins the message, the prototype, and the stack frames of the thrown error (upstream 4944b4fa14).

### The terminal retains output in chunks

`BoundedTextBuffer` in `@neo/terminal-bash` is a linked list of chunks with running UTF-8 byte and newline counts that evicts from the head. It retains the same text as before: the longest code-point-aligned suffix within the byte and line limits, including lone and split surrogates. `tests/session-buffer.spec.ts` compares it with the previous algorithm on deterministic chunk streams (upstream `session.ts` at `bb6cdc3826`).

## Alternatives considered

**Let each tool's schema reject truncated arguments.** Rejected: a truncated string is still a valid string, so a shortened command or path passes validation and runs.

**Keep failing a sandbox request that does not widen.** Rejected: the failed call costs a model round and protects nothing, because the call already holds the mode it named.

**List the waiting tools under `exclude`.** Rejected: an excluded tool is transparent, so the same call repeated on both sides of a wait would still count as a loop although the wait changed the state it reads.

**Report only the failure code and status of a child, as upstream does.** Rejected: an OpenAI-compatible local server reports most failures under one generic code, so the message is the fact that tells them apart. The length limit bounds what the parent pays for it.

**Port the upstream features of the same range** (automatic resume, an interruptible `job_output`, completion notices that carry job output, the todo reminder). Deferred: they add capabilities, none corrects a defect, and each needs its own port.

## Consequences

A response with incomplete tool-call arguments now costs up to the retry policy's `maxRetries` additional requests before the turn fails, where it used to run a tool on truncated arguments. The default `policyKey` changed with the retryable set, and the stored ACP session for the empty-response retry case was updated to match; the snapshot lane is not part of CI. A partial `grep` or `glob` result is longer by its diagnostics and note. A model that names a weaker sandbox mode gets no narrower sandbox, by design. A model that polls `job_output` without end no longer draws the repeat reminder. A parent model reads provider failure text, limited to 500 characters and one line. The vendored Cordis differs from its upstream by one more recorded modification. Each behavior is pinned by tests in its package.
