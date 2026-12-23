# Agent Note: the run_code instructions say that each call starts fresh

Status: implemented

## Problem

Every `run_code` call runs its program in a new worker thread, and the code-runtime seam's contract is that no state survives from one run to the next ([Code Mode](2026-06-15-code-mode.md) rejected a persistent kernel so that every request stays a function of the session log; `code-runtime-worker-thread`'s suite pins it with `keeps runs isolated: no state survives from one run to the next`). The instructions the model reads before writing a program said how to call tools, how failures arrive, what may overlap and what comes back. They did not say that the program's own declarations are gone when the call returns.

A model used to notebooks assumes the opposite. It defines a helper or fetches a list in one call and refers to it in the next, and the second program fails with `ReferenceError: x is not defined` (`NameError` under a Python runtime). That costs a failed call and a retry, and it matters more once programs are used for longer work, such as reading a document in parts across several calls.

## Decision

One more bullet closes the fixed instructions of both SDK flavors (`SDK_INSTRUCTIONS` in `packages/core/tools/src/ts-types.ts` and `py-types.ts`), in the wording of the bullets around it:

```text
- Each call runs in a fresh scope: nothing a program declares (variables, functions, imports) persists to the next call — compute it again, or keep in a file what a later program must read.
```

The sentence is the same in both flavors because the contract is the seam's and not the TypeScript runtime's. It names what does not persist in the terms a program is written in, and it gives the two ways out: compute again, or write a file. It is the last bullet because the others describe one program and this one is about the next.

`ts-types.spec.ts` and `py-types.spec.ts` pin the bullet and its place before `The available tools:`. The copies of the instructions in the package README, in three `acp-agent` expected system prompts and in the three recorded `headless-agent` session logs of the `advanced-toolchain` scenario carry the same line.

## Alternatives considered

- **Leaving it to the error.** A `ReferenceError` does tell the model what went wrong, after the fact and at the cost of a call. One sentence in a prefix that is already cached is cheaper than one failed program.
- **Saying it in the failure message alone**, for a `ReferenceError` only. The bridge does add a sentence to that failure ([fresh-scope note](../bug-fix/2026-12-22-run-code-undeclared-name-says-fresh-scope.md)), and it still spends the failed call: the two are kept together, the instructions to prevent the failure and the sentence to explain it.
- **A persistent kernel**, so that the assumption becomes true. Rejected in the Code Mode note for reasons that still hold: state outside the session log.
- **Saying it in the `run_code` tool description.** The description is read under `both` mode as well, where the SDK section is also present; the usage contract lives in one place, the SDK instructions.

## Consequences

- The request prefix under `code` and `both` grows by 190 characters, once, in a section that is byte-stable for an unchanged tool set. Deployments in `native` mode are unaffected.
- The instructions now promise the seam's contract to the model. A backend that kept state between runs would make the sentence false and would have to change it.
- How often a model relied on state across calls was measured for the failure sentence: in the logged deployment, 68 of 134 `ReferenceError: <identifier> is not defined` failures read a name declared in one of the eight programs before, out of 46,956 calls. The effect of the bullet was not measured: whether it lowers that count is to be read from the weekly reports.
- The `acp-agent` and `headless-agent` snapshot fixtures were edited by hand. The snapshot lane is not part of CI and was not re-recorded.
