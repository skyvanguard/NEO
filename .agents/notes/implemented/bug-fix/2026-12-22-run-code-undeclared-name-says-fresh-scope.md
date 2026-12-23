# Agent Note: A `run_code` program that reads an undeclared name is told its scope is fresh

Status: implemented

## Problem

Each `run_code` call runs its program in a fresh worker, so nothing one program declares exists in the next. The model sometimes writes as if it did: it declares `const r = await tools.bash(...)` in one program and reads `r.stdout` in the next. The second program dies with `ReferenceError: r is not defined`, and that line does not say why a name the model has just declared is missing.

In the session logs of one deployment (the 46,956 `run_code` calls and 3,482 failures measured for [the located failure messages](2026-12-22-run-code-failures-say-where.md)), 134 failures were `ReferenceError: <name> is not defined`. In 68 of them one of the previous eight programs of the same session had declared the name, and in 29 of those it was a one-letter result variable. Of the rest, 57 named something no nearby program declared, 8 named something this runtime does not provide (5 of them `require`), and 1 named something the same program declared further down.

Nothing tells the model beforehand. The `run_code` description says the program is the body of an async function and that only what it prints or returns comes back; the `tools:sdk` section says how to call tools, catch `ToolCallError`, overlap calls and emit results. Neither mentions state between programs. The package README lists "`run_code` state is fresh per run" as a limitation, which the model does not read.

## Decision

The `run_code` bridge adds one fixed sentence to that failure. `failureMessage` in `packages/core/tools/src/code-mode.ts` applies when the failure kind is `exception` and the first line of the runtime's message is exactly V8's `ReferenceError: <identifier> is not defined`, and puts the sentence on a line of its own after the runtime's message:

```text
Error: code run failed (exception): ReferenceError: r is not defined
at line 2 of the program:
2 | console.log(r)
  |             ^
    at <anonymous> (line 2:13)
Each run_code program starts with a fresh scope: nothing declared in an earlier program exists here. Declare or compute the value in this program; keep in a file any value a later program must read.
Captured output:
...
```

- **Only the first line decides.** The pattern is tried on the first line of the message alone, so the rest of the message, which the runtime is free to reword, never decides whether the sentence is added. A first line longer than 512 characters is not tried: a program chooses the text of what it throws, and a line of millions of characters overflowed the regular expression engine's stack in the host process when a review tried it. A `ReferenceError` with another cause (`Cannot access 'x' before initialization`), a `TypeError`, an uncaught `ToolCallError`, a failure of another kind, and a message that has the wording on a later line get nothing.
- **The text is fixed and names no identifier.** The bridge keeps no record of earlier programs, so it cannot tell a name an earlier program declared from a misspelled one or from `require`. The sentence states what holds in all of those cases and does not claim the name was declared before. The first line already names the identifier.
- **It says "a file" and names no way to write one.** Which tools a program can call differs per agent, and the worker runtime documents no file API of its own. A program can in fact reach Node's by dynamic `import()`, which follows from the runtime's trust posture and is not a documented promise.
- **It follows the runtime's message.** The runtime now says where the program failed ([located runtime failures](2026-12-23-run-code-runtime-failures-say-where.md)): the error, the program line with its text and a caret, and the frames inside the program, about 150 characters for a one-line cause. The failure therefore reads in the order a person would report it: what failed, where, and then why a name the model has just declared is missing. The same order holds for a program that does not parse, where the advice follows the excerpt. The sentence stays ahead of the captured output, which has no bound, and the first line stays byte-identical, so a search of the logs for `code run failed (exception): ReferenceError: ` finds the same failures as before. When the runtime cannot place the failure it sends V8's stack unchanged, and the sentence then follows that stack.
- **The bridge owns it, not the runtime.** The worker runtime runs one program for any consumer; it does not know the tool is called `run_code` or that one program follows another in a conversation. That state is fresh between calls is a statement about Code Mode.

`tests/code-mode-failure-text.spec.ts` runs the real `WorkerThreadCodeRuntime` through `ctx.tools.execute`, the path a production failure takes: two programs run, the second reads a `const` the first declared, and the whole text is asserted, with everything after the first line taken from the runtime's own failure for the same program. It also asserts V8's first line, so a runtime change that rewords that line fails the test instead of silently removing the sentence. `@neo/code-runtime-worker-thread` is a devDependency of `@neo/tools` for this, as it already is of `@neo/spill-policy`.

## Alternatives considered

- **Saying it in the `run_code` description or in the SDK instructions.** That is where the model would learn it before failing, and the bash tool's description already says the same of its shell ("Each call runs in a fresh shell: no state ... persists between calls"). Both texts are part of the request prefix: changing either makes every live session re-read its whole context on the model server, which takes minutes for a long session. Not rejected on its merits; it is left as an owner decision, and this change only makes the failure say it.
- **Tracking the names earlier programs declared, so the sentence could be exact** ("`r` was declared in an earlier program"). The bridge would have to parse every program for its top-level declarations (`const`, destructuring patterns, functions, classes, imports), which needs a parser this package does not have, since the type-strip returns text and no syntax tree. It would have to keep those names per session and per agent, rebuild them from the logged `run_code` arguments when a session resumes, or the sentence would change after a restart, and decide how far back a declaration still counts, across compaction. That buys an exact sentence for 68 of the 134 logged failures. The other 66 would get the generic sentence anyway, and the generic sentence is already true for the 68.
- **Repeating the identifier in the sentence.** The line above names it. A fixed text is pinned verbatim by the tests and is the same in every log.
- **The sentence as the second line, between the error and the rest of the runtime's message.** This was the first version, written while the rest of the message was V8's stack: seven frames and about 700 characters at master `31e0acd001`, all but one of them the worker's and Node's own, which would have pushed the sentence to the ninth line. With the located message it would separate the error from the line it happened on and read as `…a later program must read.` followed by `at line 2 of the program:`.
- **The sentence before the runtime's message, or after the captured output.** Before, the explanation would precede the error it explains and replace the first line that log searches match. After the output, it would follow text of any length.
- **Adding it in the worker runtime**, next to the advice for a program that does not parse. That advice needs the parser's position, which only the runtime has. This sentence needs nothing the bridge lacks, and it speaks of `run_code`, a name the runtime does not know.
- **Matching every `ReferenceError`.** `Cannot access 'x' before initialization` is an ordering mistake inside one program; a fresh scope does not explain it.
- **A scope that persists between programs.** Rejected with Code Mode itself: state carried across calls would be invisible to the session log ([Code Mode note](../feature/2026-06-15-code-mode.md)).

## Consequences

- Each matching failure grows by 199 characters. In the logged deployment that is 134 of 46,956 calls. The text is part of a tool result at the tail of the conversation, so no cached prefix changes.
- For 68 of the 134 logged failures the sentence names the cause. For the other 66 it is true and beside the point: 57 need the name declared, which its second half says; 8 need something the runtime does not provide, and the sentence does not say what to use instead; 1 has its declaration in the same program. The same holds for a name read inside code the program created: `new Function('return r')()` sees no local of the program, fails with the same line and draws the sentence, although `r` is declared one line above.
- With this change alone the model learned that state is fresh only after one program had failed on it. The SDK instructions say it up front since the day after ([instructions note](../feature/2026-12-23-run-code-instructions-say-each-call-starts-fresh.md)); the sentence stays for the program that reads an undeclared name anyway.
- No trial against the deployment's model was run. Whether fewer programs repeat the mistake is to be read from the logs after deployment.
- The match depends on V8's first line reaching the bridge unchanged. A runtime of another language words the failure differently (Python's `NameError: name 'r' is not defined`) and gets no sentence.
- The behavior is pinned by package tests over the real runtime. No snapshot of an assembled application exercises a failed program.
