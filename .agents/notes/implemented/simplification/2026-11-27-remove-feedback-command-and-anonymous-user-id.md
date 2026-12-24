# Agent Note: Remove the /feedback command and the anonymous user id

Status: implemented

## Problem

NEO inherited two small capabilities, and the same cleanup removed both.

The `/feedback <text>` command let a user put a remark about a session into that session's log. Its motivation stands on its own: a user who notices something wrong mid-session otherwise has nowhere to put the observation. Telling the model spends a turn, changes the conversation the user was having, and buries the remark in derived history; writing it elsewhere loses which session it concerned and at which point. The command therefore recorded the text as a log-only session event without model tokens, a turn of work, or any change to the request in progress.

The anonymous user id was a random UUID stored in one file under the harness home. It was introduced so that the telemetry collector could aggregate sessions per user and count active users, then shared with the command's acknowledgement so that an operator could correlate a remark with exported records, and finally sent by the first-party provider adapter (since removed) as a request header so that the upstream vendor could correlate requests across sessions.

The change that removed [session telemetry](2026-11-27-remove-session-telemetry.md) removed the command with it and records no separate reason. What the record does show is that the remark never had a product or model consumer, which the original design deferred, and that the one consumer the stored event later gained was session telemetry, which used it to release a session's records or to say that nothing had been shared. Without telemetry, a remark would have been written to a local log that nothing reads. The id's three consumers were the telemetry export, the command's acknowledgement, and that adapter; they were removed in turn, and the commit that deleted the id's package records that it had no consumer left.

## Decision

Both are deleted with no replacement. `@neo/command-feedback`, its base-bundle row, and the `/feedback` command went with session telemetry. `@neo/anonymous-user-id` and the `packages/identity/` group went with the [first-party provider adapter](2026-10-13-remove-first-party-provider-adapter.md). Nothing mints that identifier any more, and no request carries it.

### Surviving log tolerance

One compatibility rule survives, and this note owns it. A session log written before the removal can contain a `feedback/record` event whose data is `{ text }`. The event carries no `ignorable` marker, and session persistence refuses a log that contains an event type the build does not know and that is not marked ignorable. `RETIRED_SESSION_EVENT_TYPES` in `packages/session/session-persistence/src/coordinator.ts` is the exception list that keeps such logs loading.

A retired event stays in the stored log and is returned by reads, but no fold, projection, or model history consumes it. The session can be resumed and continued after it. A type enters the list no later than the change that removes its last producer, and an entry is never removed, because old logs keep the type forever. The list is closed and maintained by hand: an unknown required type that merely resembles a retired one is still refused. The list also holds the request record of the removed vendor search provider, which the [search provider removal](2026-11-27-remove-vendor-web-search-provider.md) describes. The unknown-event refusal itself belongs to the [session-log version mechanism](../architecture/2026-08-10-session-log-version-mechanism.md).

The stored remark is user-authored text. It stays in the log, on the user's disk, exactly as the user typed it.

A harness home that ran an earlier build can still hold the id file, `.anonymous-user-id`. Nothing reads, writes, or deletes it.

### What remains

`packages/feedback/` now holds only [message feedback](../architecture/2026-08-10-message-feedback-sidecar.md): a rating and an optional note attached to one assistant message, stored in a sidecar outside the session log. It never depended on the command or the id.

`CommandDefinition.recordInput` in `@neo/commands` was added so that `/feedback` could keep its text out of `command/run`, leaving the domain event as the only copy. The option remains a general one; no shipped command sets it to `false`.

The catalog adapter passes `GenerateOptions.sessionId` to the provider SDK's stream options and adds no user identity. The static application headers it sends are owned by the [attribution-header decision](../architecture/2026-06-21-mandatory-app-attribution-headers.md).

## What the removed design had settled

**A remark is a domain event, and the command is one trigger.** Feedback owned its event, and a producer function independent of the command appended it, so another surface could record the same fact without pretending to run a command and a consumer could select remarks without parsing command records. The command's own run record omitted its arguments, so there were not two authoritative-looking copies of one remark.

**The model never sees it.** A remark is about the session, not input to it. Injecting it as a user message would change the next request and make the remark part of the conversation it comments on.

**The text is verbatim.** Surrounding whitespace was dropped and nothing else was parsed, so a remark that began with a slash or a category word could still be recorded as written.

**Acknowledgement states the present policy and promises nothing.** The reply named the receiving session and said, in one sentence, whether session sharing was enabled, feedback-gated, disabled, or not configured. It never claimed delivery or retention, because the hand-off to the exporter was a non-blocking enqueue and a later reconfiguration could change what was shared. The sharing vocabulary belonged to the telemetry seam, not to the exporter package, so every backend had to disclose a policy and the command never depended on an optional backend. The reply reported that the remark was in the log, not that it was on disk: nothing forced a flush, so a remark recorded just before a crash could be lost with any other unflushed tail. The command read the telemetry service optionally at handler time, not as a declared injection, so it loaded and ran with no telemetry mounted.

**Known limits.** The command existed only where a surface exposed slash commands: the Web client did, while headless mode, ACP, and JSON-RPC did not. A web session that was still blank rendered no command row, so a remark recorded before the first message got no visible acknowledgement. A remark could not be amended or withdrawn, because the log is append-only and the package added no tombstone.

**An anonymous id is random and never derived.** An id hashed from the hostname, a network address, or a git remote is reversible, which makes "anonymous" a fiction; an earlier ruling to derive it that way was superseded. Loss was accepted: deleting the file minted a new id at the next launch, because recovery would need derivation material that conflicts with anonymity. One harness home was one user and separate homes could not be linked. The file was read once per process, so deleting it mid-run changed nothing until the next launch; concurrent first launches were settled by an exclusive create, the loser rereading the winner's id, although a reread that landed inside the winner's create-to-write window could still leave each process with its own id for that run, converging on the stored value at the next launch; and a read-only home got an in-memory id for the process instead of blocking the consumer.

**Identity is a standalone fact with one owner.** The id lived in its own file, not inside one feed's document, and moved to its own package when a second consumer appeared, so that the command did not depend on an exporter backend and two implementations of one file contract could not drift. The id was created only by an act that used it: an empty remark or a failed credential lookup did not create the file.

**A per-user value never goes into provider-neutral headers.** The attribution helper is static application identity sent by every HTTP adapter; putting a stable per-user value there would have sent it to unrelated providers. That adapter already sent a session header so that the provider could correlate turns within one conversation; the user id was added because nothing it sent was stable across sessions. The id travelled only in that adapter's own headers, never in the request body, where a field can affect the provider's schema, logging, caching, or tokenization, and it was never written to the session log. The recipient was the adapter's resolved base URL, so a configured gateway received the id too and had to be treated as an identity recipient. The header was not tied to the telemetry opt-out, because the provider and the collector are different recipients with different purposes and one switch would have hidden that.

## Alternatives considered

**Keep the command and its event without a consumer.** Not taken, and the record gives no reason: the command was deleted in the change that removed the only consumer of its event. The original design had shipped in exactly that state, an event with no product or model consumer, before telemetry began to read it.

**Keep the id package after telemetry went.** This was the state between the two removals: the package stayed while that adapter still sent the id, and was deleted with the adapter, its last consumer.

The removed designs had also decided the following.

**Use the command's run record as the feedback record, or store the text in both.** Rejected because the first couples a domain fact to one trigger and the second keeps two payload copies with no useful distinction.

**Inject the remark as a user message.** Rejected because it makes the remark model-visible, changes the run being commented on, and consumes tokens.

**Offer a model-facing tool instead of a command.** Rejected because feedback is a direct human observation: routing it through the model spends a turn, lets the model paraphrase the user's words, and makes the record depend on the model choosing to call the tool.

**Parse categories or severity out of the text.** Rejected as speculative: no consumer needed the structure, and any control word makes the corresponding literal remark unrecordable. Verbatim text can be narrowed later; parsed text cannot be widened.

**Register the command inside the command registry's package.** Rejected because the registry is not a home for command implementations.

**Show the sharing status through a client RPC and a badge.** Rejected because the acknowledgement is produced by the host and the web client already rendered command results verbatim; a second surface would have added a wire contract for one sentence.

**Derive the id from the hostname or an address hash; attach it to every exported record; inject it from the launcher through configuration; keep it in the home-path package.** Rejected, in order, because a derived id is not anonymous; because per-record attributes grow the wire when one resource attribute per batch already aggregates; because a runtime fact inside deployment configuration conflates the two and every launch surface would need wiring; and because the path package computes paths and performs no I/O.

**Send a provider-specific user id, a fixed header from configuration, or a body field.** Rejected because a separate id cannot correlate with the other consumers, deployment configuration cannot carry a runtime identity, and body fields are not transport metadata.

## Consequences

A user can no longer attach a free-text remark to a session as a whole. Message feedback covers a rating and a note on one assistant message, and it stays local. There is no acknowledgement that names a session's sharing policy, because there is no sharing.

The user id reaches no model provider and no collector, so a provider cannot use it to correlate NEO's requests across sessions. The vendor-specific session and user headers went with that adapter. A session's own id is still handed to the provider SDK, as described above, so requests within one session can be tied together wherever that SDK sends it.

The session event set lost `feedback/record`, and the persistence load path carries a permanent exception list for retired types.

Reintroducing a session remark requires a reader for it, and a new proposal; the conclusions above say what the event, the command, and the acknowledgement should look like. Reintroducing an identifier requires a recipient and a stated purpose, and it must name every endpoint that receives the value.

## Verification

`packages/feedback/` contains only `message-feedback`, and `packages/identity/` does not exist. `packages/bundle/base/tests/base.spec.ts` asserts that the base bundle declares no `command-feedback` row and no `@neo/command-feedback` dependency. No source file references the id file or its accessor.

`packages/session/session-persistence/tests/coordinator-contract.ts` pins the tolerance across a cold read, and the JSONL and SQLite backends both run that suite: the case `opens and continues a log containing a retired event type, still refusing unknown required types` writes a log holding `feedback/record`, reopens it in a fresh backend lifecycle, reads the event back, derives the same model messages as without it, resumes the session, appends a second turn, and checks that a log holding an unknown look-alike type is still refused.
