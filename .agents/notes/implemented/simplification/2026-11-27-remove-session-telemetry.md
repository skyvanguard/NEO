# Agent Note: Remove session telemetry

Status: implemented

## Problem

NEO inherited a session-telemetry capability from the upstream project: a seam package that captured session-log records and passed each one through a redaction hook, an OpenTelemetry backend that exported the records as OTLP logs, a row for that backend in the shared base bundle, and a boot switch that disabled the row from the environment.

The upstream motivation was sound for the upstream project. A deployment that wants sessions in an observability stack must otherwise hand-roll a session-log consumer: subscription, lifecycle handoff, and redaction of a log whose file contents and command output can embed credentials. The upstream project's internal deployment also had no view of user sessions, so its base bundle mounted the backend with a production collector endpoint built in.

NEO has no such deployment, and its [README](../../../../README.md) states the opposite posture: a local model, no telemetry, nothing leaving the host. The fork's first commit already shipped the row disabled, with its mode fixed to the non-exporting one and its endpoint pinned to loopback. The comment on that row gave the reason: mirroring raw session-log records onto an external collector with no redaction was intentionally gone for a private, local-first offensive-security harness, and the configuration block stayed only to document its shape. What remained was two packages, six OpenTelemetry dependencies, a boot switch, and test fixtures for a capability that no shipped composition could run.

## Decision

Session telemetry is deleted with no replacement and no compatibility layer. `@neo/session-telemetry` (the seam, its capture coordinator, and the `session-telemetry/record` redaction waterfall), `@neo/session-telemetry-otel` (the OTLP exporter and its OpenTelemetry dependencies), the base-bundle row, the `NEO_TELEMETRY_DISABLED` boot switch, and the test fixtures that targeted the row are gone. No environment variable, configuration key, or plugin row selects a reporting mode, because there is no reporter.

The removal leaves no durable or wire format behind. Telemetry read the session log and exported a projection of it; it wrote no session event, so no stored session contains a telemetry record and the load path tolerates nothing on its account. The same change removed the `/feedback` command, whose stored remark is the record that does survive in old logs; the [feedback and anonymous-id removal](2026-11-27-remove-feedback-command-and-anonymous-user-id.md) owns that tolerance.

Two things the telemetry work introduced remain because other code depends on them. `Session.firstLiveSeq`, the boundary between a session's constructor seed and its live events, was exposed for telemetry and is now read by session persistence. The bounded, escalating process shutdown was added because the exporter's exit drain could hang the launcher; it protects against any wedged disposer and is owned by the [CLI shutdown decision](../bug-fix/2026-08-03-cli-signal-shutdown-escalation.md).

## What the removed design had settled

A reintroduction starts from these conclusions, not from the deleted code.

**The harness supplies the capability; the deployment owns the destination and the content.** The harness's responsibility ended when it handed a record to the backend. Batching, retry, queueing, and loss policy belonged to the reporting SDK, so delivery was best-effort and at-most-once across a crash.

**Every record passes a redaction point before any backend sees it.** An earlier upstream version exported raw session events verbatim, and the upstream project's legal review declined it. The revived design added a waterfall event that every record traversed first. Redaction applied to the exported copy only and never rewrote the session log, and a rule that threw withheld the record. The seam shipped no rules of its own, so a deployment that mounted none exported records exactly as captured: full user and assistant text, tool arguments and results, the system prompt, the local working-directory path, and any credential embedded in them. Where rules were mounted, exported bodies could differ from the log, so a receiver could not treat the stream as a byte-exact replica.

**Reporting requires a positive choice.** The upstream project had two outbound feeds, this session backend and a report sent by its SDK project launcher, and both first reported by default. That was reversed: one mode setting became the consent for both, and an unset or empty mode exported nothing and constructed no transport, because a missing setting is not an authorization to send complete session content. The feedback-gated mode permitted session sharing only; the launcher feed required the full mode. The session backend rejected an unknown mode before it read any transport configuration. The launcher feed behaved differently: it froze consent from the launching environment before its command loaded a project `.env` or ran project code, so a project could not grant reporting of its own configuration, and an unsupported value denied instead of throwing, since telemetry may never change a command's result. That launcher and its feed were deleted upstream, before the fork, by the [SDK project toolchain removal](2026-08-11-remove-sdk-project-toolchain.md). A separate hard opt-out, set by any non-empty value including `0` and `false`, acted in the launcher's patch layer, before the Loader, because a Cordis row has no configuration-level disable and the exporter validated its URL at construction. Test rigs set that opt-out for the whole process, so a test that selected an uploading mode stayed local unless it supplied its own collector.

**Three delivery modes.** The first delivered every record immediately. The second delivered the not-yet-released log prefix only when the user recorded feedback, bounded by that feedback event; records appended afterwards stayed local until the next feedback. The third exported nothing and stayed mounted only to tell a user who recorded feedback that it had not left the process. Feedback-gated delivery read the canonical log on demand instead of buffering copies, so a session that never recorded feedback cost no telemetry memory in proportion to its length, redaction ran with the rules mounted at feedback time, the work at feedback time grew with the unreleased prefix, and a crash before feedback exported nothing. Such a stream carried no error or shutdown records, so their absence was not a crash signal. Only the immediate mode exposed the public hand-off; the gated mode held a private backend capability, so no other caller could enqueue a record while a replay ran. A release was triggered only by a feedback event already stored in the session's own log at its sequence number, so a direct service call, or a feedback event absent from the canonical log, uploaded nothing.

**A resumed or forked session exports only what its own process appended.** Capture started at the session's construction boundary. Re-exporting a resumed session's history or a fork's inherited prefix billed every resume for its full history and doubled counts on collectors with no ingest deduplication; receivers stitched fork lineage from the parent id and seed length instead. The cost was that a resume never backfilled records the previous process had failed to deliver. The synthetic turn closers written when a crash-interrupted log is repaired were deliberately not exported: they could not complete the remote turn whose real tail died in the crashed process's queue, so a never-closed turn on a resumed stream meant that the previous process died inside it.

**Stream chunks are projected, not mirrored.** Only the first chunk of each step of a turn was exported, as the signal that a stream had started; the step's content was already complete in its assembled assistant message.

**The batch processor is the only flusher.** Forwarding a turn-boundary flush hint to the SDK provider produced three silent-loss paths: a dispose racing an in-flight flush, overlapping hints displacing the retained promise, and the provider's fixed flush timeout rejecting while the processor still drained. The hint was dropped and the processor's schedule governed cadence: ten-second batches while a session ran, so a crash lost at most the last interval and export was never exit-time only.

**Exit must be bounded outside the SDK.** A process-level bound on exit was first deferred, because the SDK's parameters appeared to bound the backend's drain to a few seconds. A reproduction then showed that the SDK's batch-processor shutdown can wait indefinitely on an in-flight export before its own timeout applies. The exporter's per-attempt timeout and a single queue-sized batch kept an ordinary unreachable-collector drain near one second, the backend bounded its whole shutdown at three seconds, and the launcher bounds the whole plugin tree.

**Records were logs, sent once per batch with gzip.** Event bodies carried full content, which is why compression was on.

## Alternatives considered

**Keep the packages with the row disabled.** This was the fork's state from its first commit until the removal. The row never mounted, and by its own comment the configuration stayed only to document a shape; this note now carries that record. Keeping the packages also kept the OpenTelemetry dependencies, the boot switch, and the fixtures in a product whose README says it has no telemetry.

**Keep the backend mounted in its non-exporting mode.** The upstream project chose this over an unmounted plugin because the disabled mode could still tell a user who recorded feedback that nothing was shared, and because it gave every profile one row to patch. The `/feedback` command was removed in the same change, so that mode had nothing left to explain.

**Keep reporting on by default and improve the disclosure, or default to feedback-gated delivery.** Both were rejected upstream before the fork existed: disclosure does not turn a missing setting into consent, and a feedback-gated default would still upload when a user recorded feedback. The upstream project rejected removing both implementations at that time because its internal deployments needed the explicit modes; NEO has no deployment that uses them.

The removed design had also decided the following, and a reintroduction should not reopen them without new evidence.

**Redact at the receiver.** Rejected because receiver-side redaction ships the secret first and scrubs it second.

**Ship a built-in conservative rule set.** Rejected because the harness cannot know which patterns are secrets in a given deployment, a shipped list invites false confidence while catching only known shapes, and false positives would corrupt exported bodies for consumers who never asked.

**Map sessions onto OpenTelemetry spans.** Rejected because the span model is lossy for forkable, interruptible sessions; it belongs to a consumer with real span queries to serve.

**A durable outbox with per-sink cursors and at-least-once delivery.** Deferred, not rejected: it is a purely additive layer behind the same hand-off, to be built when a deployment states a crash-loss requirement. A durable spool of pre-feedback records was deferred on the same terms, since it adds storage, cleanup, and confidentiality policy to a mode whose intended behavior is to upload nothing when the process exits before feedback.

**Replay the full log when no handoff cursor survived.** Shipped once, then narrowed to the construction boundary for the billing and double-counting reasons above. A deployment that needs backfill needs the outbox, not replay. Threading the pre-repair boundary through loading, so that crash repairs exported as live events, was rejected with it: it would have coupled three packages in order to remove the never-closed-turn signal.

**Forward flush hints to the provider.** Shipped once, then removed for the loss paths above. If a deployment states a turn-boundary latency requirement that the batch schedule cannot meet, call the batch processor's own flush, never the provider's timeout-wrapped one.

**Open a session permanently after its first feedback.** Rejected because later work would be shared without another feedback act. Releasing one pending prefix per feedback has the smaller state machine and the narrower sharing boundary.

**Buffer redacted records, or their sequence numbers, until feedback.** Rejected because the canonical log already supplies the events, their order, and their identity; a second copy grows without bound for a session that never records feedback, and a second index adds lifecycle state without enabling any required behavior.

**Open the public hand-off temporarily during a feedback replay.** Rejected because a redaction listener or another reentrant caller could enqueue an unrelated record while the flag was open.

**Project-level consent markers.** Rejected because one mode setting already expressed consent, and a second source would create conflicting settings.

## Consequences

NEO cannot export a session to an observability stack. A deployment that wants one must read the stored session log itself and owns subscription, lifecycle handoff, and redaction, which is the burden the upstream seam existed to remove. There is no per-session delivery policy and no feedback-gated release.

The base bundle carries no reporting row, endpoint, or mode, and the workspace no longer depends on the OpenTelemetry SDK. Launcher shutdown keeps its five-second bound and repeated-signal escape; no three-second exporter bound runs inside it.

Reintroducing session export requires a deployment that asks for it and a new proposal. Because the README promises that nothing leaves the host, that proposal must also change or scope that promise. It does not revive the deleted packages by default.

## Verification

`packages/session/` holds no telemetry package. `packages/bundle/base/tests/base.spec.ts` asserts that the base bundle declares no `session-telemetry-otel` row and no `@neo/session-telemetry-otel` dependency. No workspace manifest depends on an OpenTelemetry package, no source file reads a telemetry environment variable, and `.github/workflows/ci.yml` sets none.
