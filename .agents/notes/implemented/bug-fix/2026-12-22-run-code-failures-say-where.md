# Agent Note: A failed `run_code` program is told where and why

Status: implemented

## Problem

Nearly all of the model's tool use goes through `run_code`, and when a program fails the message the worker-thread runtime writes is all the model has to repair it. The session logs of one deployment (105 logs, 2026-08-17 to 2026-12-22) hold 46,956 `run_code` calls, of which 3,482 failed. Three of the failure messages carried almost nothing:

- **A program that does not parse: 2,074 failures, 60% of all of them.** 99% were rejected by the host-side type-strip, before any worker spawned, and the message was the parser's one line: `Expected ',', got 'ident'`, 21 characters at the median, with no line, no column and no text. The model re-emitted the whole program from that; one retry in ten (200) failed to parse again.
- **A wall-clock expiry: 97 failures, each after 600 seconds.** The message was `wall-clock ceiling reached (600000ms)`. Every one of those runs had a binding call the host was still resolving (about 40 were a question to the user nobody answered, 34 a poll of a background job, 16 a shell command), and the message named none of them.
- **A cancelled run: 17 failures, every one rendered `[object Object]`.** The abort reason is an agent's cancellation cause, a plain object, and it went through `String()`.

An earlier attempt at the first one had no effect. A hint added to the worker's compile step on 2026-11-28 appeared in none of the 24 parse failures logged since: a program with a syntax error never reaches that step, because the type-strip parses first. Its test called the worker's entry point directly and so never saw the strip.

Where the parser stopped also matters. In 36% of the programs it stopped on the closing brace of the function the runtime wraps the program in, a character the program does not contain: the program was cut short, most often after a dangling `description:` (609 programs) where the model fused the inner call's argument with the outer tool's parameter.

## Decision

The runtime now writes failure messages a model can act on. All of it is in `@neo/code-runtime-worker-thread`; no interface changed.

- **A failed type-strip is located.** `src/syntax-failure.ts` reads the line the parser reports from the decoration Node puts on the error's `stack`, subtracts the wrapper's line, and builds the message from the program itself: the parser's text, `(line N of the program)`, the line before, the offending line, and the parser's row of carets under the rejected span. Only the line number is taken on trust. The carets are kept only when the line the parser printed above them is the one found in the program, and a line longer than 160 columns is windowed around them. The parser counts display columns, so the window is aimed with an estimate of its width table and the carets are redrawn under a windowed line only where the column is exact.
- **A stop on the wrapper's brace is explained, not shown.** Either the program is unfinished, and the message says it ends too early and shows its last line; or a `}` of the program's own closed the wrapper, and the message says there is a closing brace too many. The two look the same in the decoration. A second parse, of the program with one more opening brace in front, tells them apart.
- **One sentence of advice, only where there is a cause to name.** `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` means syntax that strip mode cannot erase. A bare `Expected ...` or `Unexpected token` whose mark sits on a backslash means a backslash in code, which a program escaped twice or a string closed too early leaves behind, and the advice names both; any other gets the note about a string that ended early, the cause behind most of them. A message that names its own cause (`Unterminated template`, `Bad character escape sequence`) gets no advice.
- **A wall-clock expiry names the calls still pending**, oldest first with their age, three at most and a count of the rest: `wall-clock ceiling reached (600000ms) with calls still pending: tools.job_output (598s)`.
- **An abort reason is rendered.** A string or an `Error` keeps its text; anything else, and a reason that throws when inspected, becomes `cancelled by the caller`.
- **The worker's compile hint says what is true there.** What reaches V8's compile is a program that already parsed, so the hint no longer speaks of unclosed strings: it says V8 rejected the program at compile time and nothing ran.

The tests for the located failure run the real parser through `runtime.run`, the path a production failure takes.

## Alternatives considered

- **Repairing the program** (dropping a dangling `description:` and closing the call). It would run code the model did not write, and the cut can hide more than one missing piece. The class has also faded on its own: 339 in October, none in December.
- **A generic note added by the `run_code` tool.** That is what the 2026-11-28 hint was. The tool does not know where the parser stopped; only the runtime does.
- **A second parser for the location** (acorn, the TypeScript compiler). It adds a dependency and a second grammar that can disagree with the one that decides whether the program runs.
- **Structured location fields on the error.** Node exposes none: the error carries `message`, `code` and the decorated `stack` (checked on Node 22.23 and 24.19).
- **An exact display-width table, to keep the carets on windowed lines with wide characters.** It would have to mirror the parser's own table character for character, because one column off puts a caret under the wrong token. Aiming a 160-column window tolerates an estimate; drawing a caret does not. At most 14 of the 2,077 logged programs would gain: that many were described without carets, some of them for other reasons, and all kept the line and the excerpt.
- **Pausing the wall clock while a question to the user is pending.** It would stop 40 questions from dying after ten minutes, and it changes what a documented budget means ("never pauses for anything"). Left as an owner decision; this change only makes the message say what happened.
- **Mapping the stack of an exception thrown while running to program lines.** A different mechanism (V8's stack, offset by three lines) and a far smaller share of the failures. Left out of this change and done the day after: [located runtime failures](2026-12-23-run-code-runtime-failures-say-where.md).

## Consequences

- A located syntax failure is about 500 characters (median 531, at most 905 over the logged programs) where the parser's message was about 20. It is part of a tool result at the tail of the conversation, so no cached prefix changes.
- Replayed over the 2,077 logged programs that fail the parser, the description never threw, never showed the wrapper and never produced an ill-formed string. 64% got line, excerpt and carets, 36% the early-end form and under 1% line and excerpt without carets. On the 908 plain-ASCII lines where it can be checked independently, every caret sits in the parser's own column.
- A trial against the deployment's model did not show it repairing more programs. 60 logged failing programs (36 spread across the kinds of failure, 24 whose logged retry had failed too) were replayed three times each as a failed `run_code` call at the start of a conversation, once with the old message and once with the new: the next program parsed in 173 of 180 runs with the old message and in 175 of 180 with the new. A second trial, of 12 programs with a backslash in code, gave 33 of 36 with the old message, 34 of 36 with the located message stripped of its advice and 33 of 36 with the advice. In a short, clean context the model repairs its program from any of them. The retries that failed again in the logs, one in ten, came deep into long conversations, which the trial does not reproduce; whether the located message helps there is to be read from the logs after deployment.
- The location depends on an undocumented layout of an experimental API. If a Node release changes it, the message falls back to the parser's text plus the note that nothing ran, and `tests/syntax-failure.spec.ts`, which runs the real parser, fails first.
- A failure on the wrapper's brace costs one more parse of the program. No other path pays anything.
- Not addressed here, and measured in the same logs: a question to the user inside `run_code` still ends at the wall-clock ceiling. A `ReferenceError` for a name declared in an earlier program (the model assuming variables persist between programs) accounts for about half of 134 such errors; that failure now says the scope is fresh ([fresh-scope note](2026-12-22-run-code-undeclared-name-says-fresh-scope.md)).
