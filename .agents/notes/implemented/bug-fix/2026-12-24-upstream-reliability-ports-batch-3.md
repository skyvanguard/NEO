# Agent Note: Third batch of upstream fixes ported by hand

Status: implemented

## Problem

The fork shares no commit with its upstream, so every upstream fix is reimplemented against the fork's code; the [first batch](2026-11-28-upstream-reliability-ports.md) records why, and the [second batch](2026-12-14-upstream-reliability-ports-batch-2.md) covers upstream up to `bb6cdc3826`. A triage of the session, context, web, and host packages over the upstream commits from there to `e018ed8b99` (2026-12-23) found four defects that exist in this fork:

- A step whose pressure summary failed requested the same summary again at the next step, and at every step after it, for as long as the history stayed above the threshold. On a model that reads a long request slowly, each of those requests costs minutes and returns nothing.
- A credentials document with an unquoted value that starts with `*` failed to load with the YAML parser's own error, which repeats the text after the `*`: the value.
- A credentials document with a key outside the reference grammar failed with a message that quotes the key. A key and a value written the wrong way round put the value there, and a collection written as a key made the parser emit a process warning that quotes it.
- `sessions.fork` composed the source session's preset outside any error handler, so a preset the roster no longer lists rejected the RPC and reached the client as a server fault without a code.

## Decision

Each fix is reimplemented in its owning package, one commit per fix, and the commit message names the upstream commit.

### Step compaction pauses its summary request after repeated failures

`BasicCompactionEngine` in `@neo/compaction-basic` keeps, per agent, the number of steps in a row whose pressure summary transaction failed, together with the routed target they were counted for. At the target's `maxPressureFailures` (default `3`, also settable per `modelPolicies` entry), or after one failure that is a context-window overflow of the summary request, `compactIfNeeded(agent, 'pressure', signal)` requests no summary and resolves to `null`, and one warning is logged when the pause starts. `commitRegion` removes the count when a region transaction commits through any entry point: step pressure, context-overflow recovery, `compactRegion`, or `compactNow`. A change of the routed target removes it as well. A step whose checkpoint committed and still left pressure at the threshold counts. A cancelled step and a failure before the transaction starts do not. A step that needs no summary neither counts nor ends the run, because only a committed compaction shows that a summary can be written. The count is held in memory (upstream 3f03f5f5c2 and accb6ea7a5).

A paused step runs the model-free pruning pass under the same rule as a step whose summary failed: only when the pass alone clears the threshold.

### An alias without an anchor is rejected without its name

`parseCredentialsDocument` in `@neo/credentials-local` catches the failure of `document.toJS()` and throws its own error, which names the file and the remedy and carries no cause (upstream ec60a8be13).

### An entry with an invalid name is located by line and column

The same function checks each key against the reference grammar before it uses it, and reports a key outside the grammar by the line and column of its node, which `keyPosition` finds through the parser's `LineCounter`. A key the document tree cannot locate, such as a collection, is reported without a position. The parser runs with `logLevel: 'error'`, which turns off the warning it emits for a collection key. Upstream a2cd11596a applies the same rule to a versioned document layout that this fork does not have; the port covers the entry names of the fork's flat mapping.

### A fork reports a refused preset with the preset's code

`sessions.fork` in `@neo/host-apiproxy` awaits `composeAgent` inside an error handler and maps the failure through `presetFailure`: `agent-preset-not-found` for a preset the roster no longer lists, `agent-preset-invalid` for one that cannot be mounted, and `internal` for anything else. The failure path of `agents.create` uses the same mapping (upstream c9353d6708).

## Alternatives considered

**Count every failed pressured step, as upstream does.** Rejected: a failure to resolve the model or to measure the session happens before the summary transaction, so it says nothing about whether a summary can be written, and enough of them would pause requests that were never made.

**Start the count over at a step that needs no summary.** Rejected: when pruning alone clears the threshold after each failure, the run would never reach the limit, and every return above the threshold would spend one more request that fails.

**Keep a route's count while another route runs, as upstream does.** Rejected: a route that was paused would stay paused after a switch to another model and back, although the switch is one of the two documented ways to resume.

**Prune at every paused step, as upstream does.** Rejected: each replacement makes the provider re-read the request from the rewritten node on, which is the cost the existing rule for a failed summary avoids.

**Persist the count in the session log.** Rejected: it needs a new durable event, and a restart that resumes the requests costs at most `maxPressureFailures` of them.

**Print the rejected key with its characters masked.** Rejected: a masked secret still shows its length and shape. A position tells the owner where to look and shows nothing.

**Port the upstream fixes for session deletion on a case-insensitive file system and for staging directories in the session listing.** Deferred: neither defect is reachable on the reference host, whose file system is case-sensitive and which does not use the Windows staging path.

## Consequences

While step compaction is paused the history grows until context-overflow recovery or a manual compaction commits a checkpoint, and one warning in the log is the only sign of the pause. The pause ends with the process, because the count is not persisted. `maxPressureFailures` is a new configuration key of `@neo/compaction-basic`. A manual compaction whose checkpoint is applied and whose flush then fails does not end a pause. A credentials document that fails to load no longer shows which name was wrong, only where it is. A client that forks a session whose preset was removed receives a typed error. No model-visible text and no persisted format changed. Each behavior is pinned by tests in its package.
