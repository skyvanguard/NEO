/**
 * Worker-side execution logic, written as plain functions over an injected port so the unit
 * suite can run every line IN-PROCESS against a fake port (a real worker thread is a separate
 * V8 isolate the coverage provider cannot observe).
 * @module @neo/code-runtime-worker-thread/src/bootstrap
 */

import { inspect } from 'node:util'
import type { DoneMessage, ReplyMessage, WorkerBootData, WorkerToHost } from './protocol.ts'
import { jsonStringBytesUpTo, jsonValueBytesUpTo, truncateJsonStringBytes } from './output-json.ts'
import { PROBE_BODY, describeRuntimeFailure, measureProgramFrames } from './runtime-failure.ts'
import type { ProgramFrames } from './runtime-failure.ts'
import { decodeWorkerJson, encodeWorkerJson, snapshotCodeJsonValue } from './worker-json.ts'

type IntrinsicCallable = (this: unknown, ...args: unknown[]) => unknown

const CapturedError = Error
const capturedObjectCreate = Object.create
const capturedObjectDefineProperty = Object.defineProperty
const capturedReflectApply = Reflect.apply as (
  target: IntrinsicCallable,
  thisArgument: unknown,
  argumentsList: readonly unknown[],
) => unknown
const capturedWeakMapGet = Reflect.get(WeakMap.prototype, 'get') as IntrinsicCallable
const capturedWeakMapSet = Reflect.get(WeakMap.prototype, 'set') as IntrinsicCallable

/**
 * One binding call, kept for the rejection that may answer it. The host's
 * failure reply arrives in the port's message handler, so the rejection built
 * there has a stack without a single frame of the program; only the call
 * itself knows where the program made it.
 */
interface BindingCall {
  /** The call as the program writes it: `<global>.<member>`. */
  name: string
  /** An error created inside the call and never thrown, kept for its stack, which V8 formats only if it is read. */
  site: Error
}

/**
 * The call each binding rejection answers. Held outside the rejection so the
 * program sees the same error as before, and through captured methods because
 * a rejection is recorded after the program has had its turn with the
 * built-ins.
 */
const bindingCalls = new WeakMap<Error, BindingCall>()

/** Define one public binding-error field without consulting mutable globals or descriptor prototypes. */
function defineBindingErrorField(error: Error, key: string, value: string): void {
  const attributes = capturedObjectCreate(null) as PropertyDescriptor
  attributes.enumerable = true
  attributes.value = value
  capturedObjectDefineProperty(error, key, attributes)
}

/** The port API the bootstrap needs — satisfied by `parentPort` and by the tests' fake. */
export interface BootstrapPort {
  postMessage(message: WorkerToHost): void
  on(event: 'message', listener: (message: ReplyMessage) => void): void
}

/**
 * A writable stream's `write` slot, as the bootstrap patches it (see
 * {@link captureStreamWrites}). Method-typed so the real
 * `process.stdout`/`process.stderr` (narrower chunk parameters) remain
 * assignable.
 */
export interface PatchableStream {
  write(chunk: unknown, ...rest: unknown[]): boolean
}

/**
 * Ordered text capture under the shared outer JSON-byte budget, delivered to
 * a sink as each item lands (the real sink streams text over the port eagerly,
 * so captured output survives a mid-run termination). It includes the log
 * array syntax and string escaping in its accounting. Once exhausted it emits
 * the fitting prefix and reports the limit once; the host turns that condition
 * into an explicit `output-limit` run failure.
 */
export class LogBuffer {
  private bytes = 2 // JSON serialization of the empty logs array: []
  private entries = 0
  private truncated = false
  // Explicit fields, not constructor parameter properties: this module loads
  // under Node's native strip-only mode, which rejects non-erasable syntax —
  // and parameter properties are non-erasable.
  private readonly sink: (text: string) => void
  private readonly onLimit: () => void
  private readonly maxBytes: number

  constructor(maxBytes: number, sink: (text: string) => void, onLimit: () => void = () => {}) {
    this.maxBytes = maxBytes
    this.sink = sink
    this.onLimit = onLimit
  }

  /**
   * Emit text to the sink, charging it against the budget (drops + marks once exhausted).
   * @param text - the captured text to deliver.
   */
  push(text: string): void {
    if (this.truncated) return
    const separatorBytes = this.entries > 0 ? 1 : 0
    const availableBytes = this.maxBytes - this.bytes - separatorBytes
    const stringBytes = jsonStringBytesUpTo(text, availableBytes)
    if (stringBytes === undefined) {
      this.truncated = true
      const prefix = truncateJsonStringBytes(text, availableBytes)
      if (prefix.length > 0) {
        const prefixBytes = jsonStringBytesUpTo(prefix, availableBytes)
        /* v8 ignore next -- truncateJsonStringBytes guarantees the returned prefix fits. */
        if (prefixBytes === undefined) throw new CapturedError('worker output ledger produced an oversized log prefix')
        this.bytes += prefixBytes + separatorBytes
        this.entries += 1
        this.sink(prefix)
      }
      this.onLimit()
      return
    }
    this.bytes += stringBytes + separatorBytes
    this.entries += 1
    this.sink(text)
  }

  /** Remaining exact JSON-byte budget for the completion value or failure message. */
  remainingOutputBytes(): number {
    return this.maxBytes - this.bytes
  }
}

/** The five console methods the shim captures, in the seam's level vocabulary. */
const CONSOLE_LEVELS = ['log', 'info', 'warn', 'error', 'debug'] as const

/**
 * A `console` replacement whose five leveled methods render their arguments
 * `util.inspect`-style (matching real console formatting closely enough for
 * a model to recognize its own output) into the buffer. Only these five
 * exist — the program gets a deliberately small console, not Node's full
 * console API.
 * @param logs - the buffer every rendered line is pushed into.
 * @returns the five-method console object handed to the program.
 */
export function makeConsoleShim(logs: LogBuffer): Record<(typeof CONSOLE_LEVELS)[number], (...args: unknown[]) => void> {
  const render = (args: unknown[]): string =>
    args.map(arg => typeof arg === 'string' ? arg : inspect(arg, INSPECT_OPTIONS)).join(' ')
  const shim = Object.create(null) as Record<(typeof CONSOLE_LEVELS)[number], (...args: unknown[]) => void>
  for (const level of CONSOLE_LEVELS) {
    shim[level] = (...args: unknown[]) => { logs.push(render(args)) }
  }
  return shim
}

/**
 * Redirect a stream's `write` into the log buffer (the program-visible
 * `process.stdout`/`process.stderr` in the real worker), so raw writes land in emission order
 * alongside console output instead of racing down a pipe. It preserves Node's optional callback
 * contract: the callback runs asynchronously after admission, even when the log budget drops
 * the write.
 *
 * @param logs - the buffer captured writes are pushed into.
 * @param stream - the stream whose `write` slot is patched.
 * @returns the restore function (the in-process tests un-patch; the real
 *   worker never needs to).
 */
export function captureStreamWrites(logs: LogBuffer, stream: PatchableStream): () => void {
  // The slot's VALUE is stored for restore and reassigned — never invoked
  // detached, so the unbound-method concern does not apply.
  // oxlint-disable-next-line typescript/unbound-method
  const original = stream.write
  stream.write = (chunk: unknown, ...rest: unknown[]): boolean => {
    logs.push(typeof chunk === 'string' ? chunk : String(chunk))
    // Node's optional-encoding shape: the callback is whichever of the next
    // two positions holds a function (a non-function there is the encoding).
    const callback = [rest[0], rest[1]].find(
      (arg): arg is (error?: Error | null) => void => typeof arg === 'function',
    )
    if (callback) queueMicrotask(() => { callback(null) })
    return true
  }
  return () => { stream.write = original }
}

/** Bounded inspect options: deep enough to be useful, bounded so a pathological value cannot explode the rendering. */
const INSPECT_OPTIONS = { depth: 4, maxArrayLength: 100, maxStringLength: 10_000 } as const

/**
 * Prepare the program's completion value for the done message. Only lossless
 * JSON crosses, and a value that does not fit the remaining combined outer
 * budget reports `output-limit`; the host revalidates hostile traffic and
 * remains authoritative for native pipe writes the worker cannot observe.
 *
 * @param value - the program's completion value.
 * @param remainingOutputBytes - exact bytes left after captured logs.
 * @param maxOutputBytes - the configured cap named in an overflow diagnostic.
 * @returns the done-message fragment: `{}` for `undefined`, else a flat wire `{ value }`.
 */
export function prepareCompletion(
  value: unknown,
  remainingOutputBytes: number,
  maxOutputBytes: number = remainingOutputBytes,
): Omit<DoneMessage, 'type'> {
  if (value === undefined) return {}
  let snapshot: ReturnType<typeof snapshotCodeJsonValue>
  try {
    snapshot = snapshotCodeJsonValue(value)
  } catch {
    snapshot = undefined
  }
  if (snapshot === undefined) {
    return prepareFailure(
      'invalid-output',
      'program completion must be lossless JSON',
      remainingOutputBytes,
      maxOutputBytes,
    )
  }
  if (jsonValueBytesUpTo(snapshot, remainingOutputBytes) === undefined) {
    return outputLimit(maxOutputBytes)
  }
  return { value: encodeWorkerJson(snapshot) }
}

/** Build the fixed overflow fragment without carrying rejected variable bytes. */
function outputLimit(maxOutputBytes: number): Omit<DoneMessage, 'type'> {
  return { error: { kind: 'output-limit', message: `outer output exceeded ${maxOutputBytes} bytes` } }
}

/** Admit one bounded failure message or replace it with the fixed overflow diagnostic. */
function prepareFailure(
  kind: 'exception' | 'invalid-output',
  message: string,
  remainingOutputBytes: number,
  maxOutputBytes: number,
): Omit<DoneMessage, 'type'> {
  if (jsonStringBytesUpTo(message, remainingOutputBytes) === undefined) return outputLimit(maxOutputBytes)
  return { error: { kind, message } }
}

/** What a thrown error is located with: the program's text and how V8 writes the program's frames. */
export interface ProgramSource {
  /** The program as the model wrote it, whose lines a failure shows. */
  readonly program: string
  /** How V8 marks and numbers a frame of the compiled program, as measured before the program ran. */
  readonly frames: ProgramFrames
}

/** Read what a thrown error says about itself and describe it against the program. */
function describeThrown(error: unknown, stack: string, source: ProgramSource): string | undefined {
  // Only an error was reported by its stack: any other thrown value was rendered as text, which is not V8's to read frames from.
  if (!(error instanceof CapturedError)) return undefined
  const call = capturedReflectApply(capturedWeakMapGet, bindingCalls, [error]) as BindingCall | undefined
  const failure = { stack, message: error.message as unknown, call: call && { name: call.name, stack: call.site.stack } }
  return describeRuntimeFailure(failure, source.program, source.frames)
}

/**
 * The failure message with the place in the program added to it, or the
 * message as it is when the thrown value supports no place. Best effort by
 * construction: this runs after the program, which may have replaced any
 * built-in the description is made with and owns every property read from the
 * thrown value, so a description that throws, or that is not text, is dropped.
 */
function locatedMessage(error: unknown, message: string, source: ProgramSource): string {
  let description: unknown
  try {
    description = describeThrown(error, message, source)
  } catch {
    return message
  }
  return typeof description === 'string' ? description : message
}

/**
 * Prepare a thrown program value without sending an unbounded stack or
 * string across the worker port. With a `source`, an error whose stack has a
 * frame inside the program is reported by its own text, the program line of
 * that frame and the frames inside the program, in place of V8's stack. That
 * message passes the same measurement as the stack would, and where it does
 * not fit the stack is measured in its place, so locating a failure never
 * turns one that fitted into an overflow.
 * @param error - the value thrown by the program.
 * @param remainingOutputBytes - exact bytes left after captured logs.
 * @param maxOutputBytes - the configured cap named in an overflow diagnostic.
 * @param source - the program and its frame measurement; omitted, the message is V8's stack as it is.
 * @returns a bounded exception or fixed output-limit fragment.
 */
export function prepareException(
  error: unknown,
  remainingOutputBytes: number,
  maxOutputBytes: number = remainingOutputBytes,
  source?: ProgramSource,
): Omit<DoneMessage, 'type'> {
  let message: string
  try {
    const detail: unknown = error instanceof CapturedError ? error.stack ?? error.message : error
    message = typeof detail === 'string' ? detail : String(detail)
  } catch {
    message = 'program threw an unrenderable value'
  }
  const located = source === undefined ? message : locatedMessage(error, message, source)
  // The place is an addition, never a cost: where the located message does not fit, V8's stack is measured as before.
  const reported = located !== message && jsonStringBytesUpTo(located, remainingOutputBytes) === undefined ? message : located
  return prepareFailure('exception', reported, remainingOutputBytes, maxOutputBytes)
}

/**
 * Appended to a compile-time SyntaxError. The host's type-strip parses the
 * program first and reports nearly every syntax mistake there, with its line
 * (see `syntax-failure.ts`); what reaches this compile is the remainder only
 * V8 rejects, such as a name declared twice or an invalid regular expression.
 * Those messages name their cause, so this adds only that nothing ran.
 */
const SYNTAX_ERROR_HINT = '\nThe program did not run: it parsed, and V8 then rejected it at compile time. Fix this and send the whole program again.'

/**
 * Render a compile-time failure's message. A {@link SyntaxError} — the only
 * error `new AsyncFunction` throws, and always a native one with a string
 * message — gets {@link SYNTAX_ERROR_HINT} appended; any other value is
 * reported bare.
 * @param error - the value thrown while constructing the program function.
 * @returns the model-facing message, saying that nothing ran when the program failed to compile.
 */
export function compileErrorMessage(error: unknown): string {
  const base = error instanceof Error ? error.message : String(error)
  return error instanceof SyntaxError ? `${base}${SYNTAX_ERROR_HINT}` : base
}

/** One awaited binding call's settlement handles, keyed by call id in the pending map. */
export interface PendingCall {
  resolve(value: unknown): void
  reject(error: Error): void
}

/** Constructor type for one program-visible binding rejection class. */
export type BindingErrorConstructor = new (memberName: string, message: string) => Error

/**
 * Materialize the real error constructor declared by one namespace.
 * @param descriptor - program-global class name and member-name property.
 * @returns the constructor injected into the program and used for rejections.
 */
function makeBindingErrorClass(
  descriptor: { name: string; memberNameProperty: string },
): BindingErrorConstructor {
  return class BindingCallError extends CapturedError {
    constructor(memberName: string, message: string) {
      super(message)
      defineBindingErrorField(this, 'name', descriptor.name)
      defineBindingErrorField(this, descriptor.memberNameProperty, memberName)
    }
  }
}

/** Create the namespace-specific rejection for one failed binding call and record the call it answers. */
function bindingFailure(errorClass: BindingErrorConstructor | undefined, memberName: string, message: string, call: BindingCall): Error {
  const failure = errorClass ? new errorClass(memberName, message) : new CapturedError(message)
  capturedReflectApply(capturedWeakMapSet, bindingCalls, [failure, call])
  return failure
}

/**
 * Build each declared error class once so calls and `instanceof` share constructor identity.
 * @param data - binding namespace declarations from the boot payload.
 * @returns constructors keyed by their owning namespace global.
 */
export function makeBindingErrorClasses(
  data: Pick<WorkerBootData, 'namespaces'>,
): Map<string, BindingErrorConstructor> {
  const classes = new Map<string, BindingErrorConstructor>()
  for (const namespace of data.namespaces) {
    if (namespace.errorClass) classes.set(namespace.global, makeBindingErrorClass(namespace.errorClass))
  }
  return classes
}

/**
 * Route host replies into the pending-call map: each reply settles its call
 * at most once, and a reply for an unknown id (stray, or a duplicate answer
 * to an id already settled) is ignored. Shared wiring between
 * {@link runWorkerMain} and the tests that exercise {@link makeNamespaces}
 * standalone.
 * @param port - the port whose `message` events carry the replies.
 * @param pending - the id-keyed map of unsettled binding calls.
 */
export function wireReplies(port: BootstrapPort, pending: Map<number, PendingCall>): void {
  port.on('message', (message: ReplyMessage) => {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.ok) {
      const value = decodeWorkerJson(message.value)
      if (value === undefined) entry.reject(new CapturedError('binding resolution must be lossless JSON'))
      else entry.resolve(value)
    } else {
      entry.reject(new CapturedError(message.message))
    }
  })
}

/**
 * Best-effort hint for a rejected binding call. The single most common lossy
 * argument a model emits is an optional field left as `undefined`, e.g.
 * `tools.attach_file({ file_path, name: opts.name })` where `opts.name` is
 * absent. JSON drops such a property, but this snapshot rejects the whole call,
 * which otherwise surfaces as a cryptic failure that also kills the surrounding
 * program. Name the offending keys so the model omits them instead of guessing.
 * Returns '' for every other shape — genuinely exotic values keep the bare
 * message — and never throws (a throwing getter is just skipped).
 * @param args - the model-supplied arguments the snapshot rejected.
 * @returns a leading-space suffix naming the `undefined` keys, or ''.
 */
function undefinedArgsHint(args: unknown): string {
  try {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) return ''
    const undefinedKeys: string[] = []
    for (const key of Object.keys(args)) {
      try {
        if ((args as Record<string, unknown>)[key] === undefined) undefinedKeys.push(key)
      } catch {
        // A throwing getter is a different, equally-rejected problem; skip it.
      }
    }
    return undefinedKeys.length === 0
      ? ''
      : ` (an optional field was passed as undefined — omit it instead of passing undefined: ${undefinedKeys.join(', ')})`
  } catch {
    return ''
  }
}

/**
 * Build the binding namespace objects the program sees: one null-prototype global per
 * namespace, each declared name an own enumerable async function that bridges over the port
 * (`__proto__`/`constructor`/`toString` are ordinary keys, never prototype collisions).
 * Lossy arguments reject before posting; clone failures and host failure
 * replies reject only the corresponding call.
 *
 * @param data - the boot payload's namespace declarations (globals + names).
 * @param port - the port binding calls are posted to.
 * @param pending - the id-keyed map each posted call parks its handles in.
 * @param nextId - the shared mutable id counter (worker-issued correlation ids).
 * @param errorClasses - per-namespace constructors shared with program globals.
 * @returns one namespace object per declaration, in declaration order.
 */
export function makeNamespaces(
  data: Pick<WorkerBootData, 'namespaces'>,
  port: BootstrapPort,
  pending: Map<number, PendingCall>,
  nextId: { value: number },
  errorClasses: Map<string, BindingErrorConstructor> = makeBindingErrorClasses(data),
): Record<string, unknown>[] {
  return data.namespaces.map(({ global, names }) => {
    const errorClass = errorClasses.get(global)
    const namespace = Object.create(null) as Record<string, unknown>
    for (const name of names) {
      Object.defineProperty(namespace, name, {
        enumerable: true,
        value: (args?: unknown): Promise<unknown> => {
          // Captured here, while the program's frames are on the stack, for a rejection built after they are gone.
          const call: BindingCall = { name: `${global}.${name}`, site: new CapturedError() }
          // A zero-argument call (`tools.foo()`) arrives as undefined. Treat it
          // as an empty argument object so parameterless tools work, and a tool
          // with required parameters called without them rejects with the
          // host's clear schema error instead of a cryptic "lossless JSON" one.
          const suppliedArgs = args === undefined ? {} : args
          let detached: ReturnType<typeof snapshotCodeJsonValue>
          try {
            detached = snapshotCodeJsonValue(suppliedArgs)
          } catch {
            detached = undefined
          }
          if (detached === undefined) {
            return Promise.reject(bindingFailure(errorClass, name, `binding arguments must be lossless JSON${undefinedArgsHint(args)}`, call))
          }
          return new Promise((resolve, reject) => {
            const id = nextId.value++
            pending.set(id, {
              resolve,
              reject: (error) => {
                reject(bindingFailure(errorClass, name, error.message, call))
              },
            })
            try {
              port.postMessage({ type: 'call', id, global, name, args: encodeWorkerJson(detached) })
            } catch (error: unknown) {
              pending.delete(id)
              const message = `binding arguments must be structured-cloneable: ${error instanceof CapturedError ? error.message : String(error)}`
              reject(bindingFailure(errorClass, name, message, call))
            }
          })
        },
      })
    }
    return namespace
  })
}

/**
 * Source the worker puts before a program's first line. It ends in a line
 * break, so the program's first line starts a line of its own whatever V8
 * writes before the prefix, and a column V8 reports on that line needs no
 * correction. How many lines precede the program is not assumed from this
 * text: {@link measureProgramFrames} reads it from a probe.
 */
const PROGRAM_PREFIX = '\'use strict\';\n'

/**
 * Compile one body as the program is compiled: a strict-mode async function
 * over the program's globals. The program and the probe that measures its
 * frames are both compiled by this one expression, which is what makes V8
 * write the same origin into the frames of both.
 */
function compileProgram(parameters: readonly string[], body: string): (...args: unknown[]) => Promise<unknown> {
  // The async function constructor, reached through an instance because `AsyncFunction` is not a global.
  /* v8 ignore next -- the arrow exists only to reach the AsyncFunction constructor; it is never invoked. */
  const AsyncFunction = (async () => {}).constructor as new (...args: string[]) => (...fnArgs: unknown[]) => Promise<unknown>
  return new AsyncFunction(...parameters, `${PROGRAM_PREFIX}${body}`)
}

/**
 * Run one strict async-function body, allowing top-level `await` and `return`, and post exactly
 * one terminal {@link DoneMessage}; a thrown program error becomes its `error` field.
 * @param port - host message port or test double.
 * @param data - the boot payload the host sent.
 * @param streams - stdout/stderr objects captured as program logs.
 * @returns after posting the done message.
 */
export async function runWorkerMain(
  port: BootstrapPort,
  data: WorkerBootData,
  streams: { stdout: PatchableStream; stderr: PatchableStream },
): Promise<void> {
  const logs = new LogBuffer(
    data.maxOutputBytes,
    (text) => { port.postMessage({ type: 'log', text }) },
    () => { port.postMessage({ type: 'output-limit' }) },
  )
  captureStreamWrites(logs, streams.stdout)
  captureStreamWrites(logs, streams.stderr)

  const pending = new Map<number, PendingCall>()
  wireReplies(port, pending)

  const nextId = { value: 1 }
  const errorClasses = makeBindingErrorClasses(data)
  const namespaces = makeNamespaces(data, port, pending, nextId, errorClasses)
  const errorClassParameters: string[] = []
  const errorClassValues: BindingErrorConstructor[] = []
  for (const namespace of data.namespaces) {
    if (!namespace.errorClass) continue
    errorClassParameters.push(namespace.errorClass.name)
    const errorClass = errorClasses.get(namespace.global)
    /* v8 ignore next -- makeBindingErrorClasses covers every declaration in the same data. */
    if (!errorClass) throw new CapturedError(`missing binding error class for ${namespace.global}`)
    errorClassValues.push(errorClass)
  }
  const consoleShim = makeConsoleShim(logs)
  const parameters = [...data.namespaces.map(namespace => namespace.global), ...errorClassParameters, 'console']

  // Compile the program separately from running it: a failure here is a
  // compile-time error in the generated code, so the report can say that
  // nothing ran instead of reading like a failure halfway through.
  let fn: (...fnArgs: unknown[]) => Promise<unknown>
  try {
    fn = compileProgram(parameters, data.code)
  } catch (error: unknown) {
    port.postMessage({
      type: 'done',
      ...prepareFailure('exception', compileErrorMessage(error), logs.remainingOutputBytes(), data.maxOutputBytes),
    })
    return
  }

  // Measured before the program runs, while the stack format is V8's own, and after the program compiled, so the
  // probe, which has the same parameters, compiles too. The probe always throws: its rejection is the measurement.
  const probe: unknown = await compileProgram(parameters, PROBE_BODY)().catch((thrown: unknown) => thrown)
  const frames = measureProgramFrames(String((probe as Error).stack))
  const source = frames && { program: data.program, frames }

  let done: DoneMessage
  try {
    const value = await fn(...namespaces, ...errorClassValues, consoleShim)
    done = {
      type: 'done',
      ...prepareCompletion(value, logs.remainingOutputBytes(), data.maxOutputBytes),
    }
  } catch (error: unknown) {
    done = {
      type: 'done',
      ...prepareException(error, logs.remainingOutputBytes(), data.maxOutputBytes, source),
    }
  }
  port.postMessage(done)
}
