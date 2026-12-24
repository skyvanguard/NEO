# Agent Note: A shell call that omits its display-only description still runs

Status: implemented

## Problem

The `bash` and `pwsh` tools take a `description`: one line that labels the call in a UI and has no effect on what runs. Both tools declared it as a required argument and validated it before execution, so a call that named a complete command and omitted the label failed with `missing required property "description"` and ran nothing.

In Code Mode a shell call is a line of a `run_code` program, such as `await tools.bash({ command })`. The rejected call throws inside the program, the program ends on that error unless it catches it, and the model has to submit the whole program again with a label that the command does not use.

Upstream deepseek-harness corrected the same defect in 8cf7820f06 for `bash` and in a4b3f48284 for `pwsh`. The fork shares no commit with upstream, so the fix is reimplemented here; the [first batch of ports](2026-11-28-upstream-reliability-ports.md) records why.

## Decision

Each tool defines its parameters with `description` optional and registers that definition with `description` appended to the `required` list of its compiled JSON Schema, which gives `['command', 'description']`.

- **The model reads the same schema as before.** The registered `parameters` object has the same keys, the same order and the same text, so the native tool schema and the Code Mode declaration of `tools.bash` and `tools.pwsh` are unchanged, and the model is still asked for a label on every call.
- **Execution and replay accept the omission.** `defineTool` validates arguments, and soft-validates logged arguments for the presenters, against the definition it was given, in which the label is optional. A call with a command and no description runs, in the foreground or as a background job.
- **A supplied description is still checked.** A value that is not a string fails schema validation, and a blank string fails with `invalid description: expected a non-empty string`. A call without a command is still rejected.
- **The pending card omits the description.** A foreground call without one is a terminal card without the line above it, and a background start is a generic card without a content block.

Upstream also changed its Web terminal card, which reads raw arguments, to recognize a one-shot call without a description. The fork's card reads the views that the tool's presenters return, and its row summary already falls back from `description` to `command`, so the client needs no change.

## Alternatives considered

- **Make `description` optional in the schema the model reads.** Rejected: the label is what a person watching the session reads above each command, and a model told that it is optional stops writing it. It would also change the text of every request that carries the schema.
- **Fill in a default label, such as the command itself.** Rejected: the card already shows the command as its title, so the default would repeat it, and a stored default would read as text the model wrote.
- **Relax the check in `defineTool` for every tool.** Rejected: a required argument is required for execution in every other tool. The two shell tools are the exception because their `description` is display-only, and each states that next to its registration.
- **Write the model-facing `required` list as a literal.** Rejected: a parameter that later becomes required would be dropped from the schema the model reads while execution still enforced it. Each tool extends the list `defineTool` compiled.
- **Port the other fixes upstream made to the runtime and model packages between `bb6cdc3826` and `e018ed8b99`.** Not applicable: each corrects a subsystem this fork does not ship (execution hosts, the retained program runtime and its nested sandbox escalation, timed user questions, auxiliary model routing, the request-finish retry event, the image request budget of a newer pi-ai). Porting one of those subsystems is a feature of its own.

## Consequences

A shell call without a description now runs where it used to fail, so a `run_code` program no longer ends on a missing label. Such a call is shown without a description line. The schema, the tool descriptions and the system prompt are byte-for-byte the same, so a deployment that caches the request prefix reads nothing again. `tests/tools.spec.ts` in each package pins the unchanged `required` list, the foreground and background calls that run without a description, the rejections that remain and both pending cards. No keyless snapshot covers the change: the package tests are its only pins.
