# Agent Note: A `run_code` program that throws is told where, in its own lines

Status: implemented

## Problem

A `run_code` program that throws while it runs reaches the model as V8's `stack`, and the stack answers "where" in terms the model cannot use. For `const cfg = undefined` followed by `return cfg.x`, the message was this, 758 characters in a source checkout:

```text
TypeError: Cannot read properties of undefined (reading 'x')
    at eval (eval at runWorkerMain (file:///…/code-runtime-worker-thread/src/bootstrap.ts:467:10), <anonymous>:5:12)
    at runWorkerMain (file:///…/code-runtime-worker-thread/src/bootstrap.ts:483:25)
    at file:///…/code-runtime-worker-thread/src/worker.ts:14:6
    at ModuleJob.run (node:internal/modules/esm/module_job:439:25)
    … three more frames of Node's
```

- **The line is not the program's.** `<anonymous>:5:12` is line 2. The function the worker compiles has three lines above the program's first: two that V8 writes for an `AsyncFunction` and one the worker adds for strict mode.
- **Most frames are not the program's.** Six of the seven are the worker's and Node's, with the path of the installation in them.
- **A rejected tool call has no frame of the program at all.** The rejection is created when the host's reply arrives, in the port's message handler, so its stack lists `bindingFailure`, `Object.reject`, `MessagePort.<anonymous>` and Node's dispatch. V8's async stack does not reach the program's `await` (checked on Node 24.19). A program that calls one tool twice could not tell from the message which call failed.

The logs behind [the located syntax failure](2026-12-22-run-code-failures-say-where.md) say how often: of 3,482 failed `run_code` calls, the errors thrown while running were rejected tool calls first (`ToolCallError`, 1,070), then `ReferenceError: <name> is not defined` (134) and `TypeError` (49). That note located the programs that fail to parse and left the runtime stack as a limitation of the package.

## Decision

The worker now reports a thrown error by its own text, the program line it comes from, that line, and the frames inside the program. All of it is in `@neo/code-runtime-worker-thread`; outside the package nothing changed, and inside it the worker's private boot data gained the program's text.

```text
TypeError: Cannot read properties of undefined (reading 'x')
at line 2 of the program:
2 | return cfg.x
  |            ^
    at <anonymous> (line 2:12)
```

- **The mapping happens in the worker, where the exception is prepared.** `prepareException` in `src/bootstrap.ts` computes the message exactly as before, asks `describeRuntimeFailure` in `src/runtime-failure.ts` for the located one, and passes the result through the same outer-output preflight (`prepareFailure`) as before. The host sends the program as the model wrote it (`WorkerBootData.program`), so the line shown is the model's own text: type-stripping replaces what it erases with spaces, and every position holds.
- **The offset is measured, not written down.** Before the program runs, the worker compiles a one-line probe, `null.probe`, through `compileProgram`, the same `new AsyncFunction` expression that compiles the program, and runs it. The line V8 reports for the probe's throw, less one, is the number of lines above a body. The location of that frame, up to the line number, is how V8 names the program as a script. The function name in it, `eval`, is the name V8 gives the program's body and its nameless functions. If V8 prints an `AsyncFunction` another way, or the prefix changes, the measurement moves with it; if the frame cannot be read, nothing is located. The prefix ends in a line break, so the program's first line starts a line of its own and columns need no correction. The probe reads a property of `null` and creates no `Error` of its own, because the program's globals are the compiled function's parameters and can shadow any name.
- **A frame is the program's only when it names that script and a position the program has.** Code the program created with `eval` or `new Function` has frames that name the program's script as their creator, not as their own, and line numbers of the created source. Such a frame is listed in V8's words, with the worker's address replaced by `(the program)`, and is never given a program line. The throw is placed at the program line that called the created code, `inside a call made there`.
- **A frame of a module the program imported is listed as V8 wrote it.** A program can `import()` a file, and when a function of that file throws, the file and the line are in no line of the program: `at Module.boom (file:///repo/lib.mjs:3:17)` is the only thing that says them. Every frame that lies within the program's frames and has a position in a script is kept, except those of Node's own scripts (`node:`) and of the worker's file, which the probe also yields: it is the file that compiled the program. Frames V8 lists after the outermost frame of the program are the worker and Node running it, and none is kept.
- **A rejected binding call is placed at the call.** Each binding call creates an `Error` when it is made and keeps it for the rejection that may answer it, in a module-private `WeakMap` reached through captured intrinsics: a rejection is recorded after the program had its turn with the built-ins, in a handler where a throw ends the worker. V8 formats a stack only when it is read, so the capture formats nothing and a formatter the program installed never runs in the handler. The message says `in its call to tools.read`.
- **The second line says only what the frame supports.** A frame V8 marks `async` is a function that was waiting at that line, so the line reads `inside what was awaited there`, or `in a call to tools.read awaited there`: the promise may have been made on another line.
- **Only frames are replaced, and only in a stack V8 wrote.** The end of the error's own text is found by its `message`, so that lines of a message that look like frames stay part of it. The stack is left exactly as it was when the message is not in it, when anything but frames follows the error's text (a line a program appended), when no frame lies in the program, and for any thrown value that is not an `Error`. A rejected binding call is the exception to the first of these: its place comes from the stack kept for the call, not from its own, so a rejection whose `stack` the program deleted or replaced is still placed at the call, after whatever text the rejection has left.
- **The description is contained, not hardened.** It runs after the program, with built-ins the program may have replaced, on an object the program owns. The unchanged message is computed first; the description runs in one `try`, and a result that is not a string is dropped; it reads at most 32,768 characters of trace and lists ten frames. The search for the message is bounded as well, because a long message looked for at every position of a long stack costs their product: a message over 65,536 characters is not located, and the message has to begin within the first 1,024 characters of the stack, where V8 puts it after the error's name. Where the located message does not fit the remaining output budget and the stack does, the stack is reported, so locating a failure never turns one that fitted into `output-limit`.
- **The excerpt helpers are shared.** `src/excerpt.ts` holds the 160-column window, the tab expansion and the row layout that `src/syntax-failure.ts` used alone before. Both new files obey the worker's source-closure rules: erasable TypeScript, relative imports.

The tests assert exact text through `runtime.run` over a real worker and repeat the same assertions on the worker's entry function in this process, where coverage is measured. The cases that tamper with `Error` or with prototypes run only in a worker. `tests/built-lib.e2e.ts` asserts a located failure through the bundled `lib/worker.cjs`: a bundler that inlined `compileProgram` would give the program and the probe different compile sites, and no test of the source worker would notice.

## Alternatives considered

- **Subtracting three.** It is right today and silently wrong the day V8 prints an `AsyncFunction` in one line more, or the prefix grows by one.
- **Counting the lines of `fn.toString()`.** It measures the printed source, not the positions V8 reports, and gives no way to recognize a frame of the program.
- **Naming the program's script with `//# sourceURL`, or compiling it with `vm` and a line offset.** Either changes how every program is compiled, and `vm` changes how a program's dynamic `import()` resolves, to obtain a number the stack already gives. A program can also carry a `sourceURL` comment of its own; with the probe, such a program is simply not located.
- **Structured call sites through `Error.prepareStackTrace`.** It is a global the program owns, and V8 calls it when a stack is first read, which can be inside the program.
- **Rendering on the host from location fields in the completion message.** The host would validate one more shape from a hostile peer, and the located text would no longer be measured by the worker's preflight.
- **Writing the call's frames into the rejection's own `stack`.** It would format a stack inside the port's message handler, where a formatter the program installed runs outside any containment, and it would change what the program reads from `error.stack`.
- **Capturing every intrinsic the description uses.** The JSON boundary does that because its result is trusted. The description's result is not: when it fails, the place is lost and nothing else, which the single `try` guarantees. The hint for `undefined` binding arguments in the same file takes the same position.
- **Keeping every frame that precedes the program's first**, such as `at JSON.parse (<anonymous>)` or Node's internals. The caret under the call says the same in less. Frames of code the program created and of modules it imported carry something the caret does not, a position in source that is not the program's, and those are kept.
- **Keeping the program's frames alone.** This was the first version. A review reproduced a throw inside an imported module: the message named the program line that called the module and nothing of where the module failed, which V8's stack had said.
- **Locating an error whose message changed after its stack was read.** Without the message there is no telling where the error's own text ends when that text holds frame-like lines; guessing costs a line of the message dropped, or a call claimed that was not made. V8 writes the message into the stack when the stack is first read (Node 24.19), so only a program that reads the stack and then changes the message is affected.
- **Rendering `cause` and inspecting thrown values that are not errors.** Neither was in the message before: `stack` holds no `cause`, and `throw { a: 1 }` read `[object Object]`. Nothing is lost, and rendering them is a change of its own.
- **Showing the type-stripped line.** The model wrote the other one.

## Consequences

- The message is shorter and holds no path of the installation: 151 characters where the stack was 758 for the `TypeError` above, 198 where it was 600 for the second of two calls to one tool, 199 where it was 1,079 for a throw in a function called from a `forEach` callback. Those were measured with the source-mode worker in one checkout; the stack grows with the install path. A thrown value that is not an error is unchanged: `throw 'x'` reads `x`. The message is part of a tool result at the tail of the conversation, so no cached prefix changes.
- The first line of the message is V8's, character for character, so anything that reads it keeps working. The frames after it are no longer V8's, and nothing may parse them as such.
- A run pays one probe, about 50 microseconds against the tens of milliseconds a worker takes to start, and each binding call one stack capture, about 5 microseconds against a round trip over the port. Both were measured on one machine.
- The mapping reads V8's stack text, which is no documented contract. The exact text was observed on Node 24.19 only: no Node 22 was at hand, and CI, which runs Node 22, executes the same exact-output tests. A frame layout the probe cannot read, or frames that stop matching it, leave the message as V8's stack; nothing false is said, and the tests fail first.
- Whether the model repairs more programs with it was not measured. The trial of the syntax message showed no difference in a short, clean context, and this change was not put through one. What to read after deployment is the share of failed runs whose retry fails again with the same first line.
- Not addressed: an exception thrown from a timer or an event callback, and a rejection nothing handles, still end the worker as `worker error: <message>` with no stack; a `cause` is still not shown; a thrown object that is not an error still reads `[object Object]`. A method the program itself names `eval` is listed as `<anonymous>`, because that is the name V8 gives the program's nameless functions.
- Each binding call keeps a captured stack until its promise is collected. With V8's default of ten frames that is small. A program that sets `Error.stackTraceLimit` to `Infinity` and leaves thousands of calls pending from deep recursion holds a stack as deep as the recursion for each, and can exhaust the worker's memory limit sooner than before; the run then ends as any worker that ran out of memory does. A program could already do the same with errors of its own.
