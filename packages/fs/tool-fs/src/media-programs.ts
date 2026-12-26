/**
 * The process layer `read_video`, `read_audio` and `watch_video` share: how a
 * media program of the host is found, bounded, run and waited for.
 *
 * The file is untrusted input to a media parser, and the programs are plain
 * `ctx.subprocess` children with no sandbox around them. The container parser
 * is fixed by the caller and ffmpeg may open nothing but local files, so a
 * playlist or script stored under a media extension is refused instead of
 * followed. What a decoder allocates follows what the file declares, not its
 * size, so the picture size and the decoder threads are bounded, one read runs
 * at a time in the whole process, and where the host has `prlimit` the address
 * space of each program that parses the file is capped.
 * @module @neo/tool-fs/src/media-programs
 */

import { extname } from 'node:path'
import type { Writable } from 'node:stream'
import type { Context } from '@neo/cordis'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@neo/subprocess'
import type { ToolExecution } from '@neo/tools'

/** Grace period (ms) of the subprocess seam's terminate escalation. */
const MEDIA_GRACE_MS = 2_000

/**
 * Time (ms) the write of a program's input is given to settle once the program has ended. A program that read
 * everything read the end of its input before it ended, but word that the write is done can come after word of the
 * exit: from a provider that runs the program elsewhere, both are answers of that host. Input whose write has not
 * settled by then counts as cut.
 */
const INPUT_SETTLE_MS = 500

/** Cap on stdout collected as text; a probe's answer is a few hundred bytes. */
const COLLECTED_OUTPUT_MAX_BYTES = 64 * 1024

/** Cap on the retained stderr of a program, a diagnostic tail. */
const MEDIA_STDERR_MAX_BYTES = 4 * 1024

/** Longest piece of a program's own error text quoted to the model. */
const DIAGNOSTIC_MAX_CHARS = 200

/** How ffmpeg and ffprobe report a picture over `-max_pixels`. */
const OVER_PIXEL_LIMIT = /exceeds specified max pixel count/

/**
 * Decoder threads per program. ffmpeg's default is one per core, each holding
 * its own pictures; two keep nearly all of the speed for a fraction of the memory.
 */
const DECODER_THREADS = '2'

/**
 * Address space (bytes) a program that parses the file may map, where the host
 * can enforce it. Twice what the heaviest ordinary file tried needed (one frame
 * of 4K 12-bit 4:4:4 HEVC: 960 MiB), and a third of what a file built to waste
 * memory took without it.
 */
const MEDIA_ADDRESS_SPACE_BYTES = 2 * 1024 * 1024 * 1024

/** How each tool names itself and what it reads, in everything it reports. */
const WORDING = {
  video: { tool: 'read_video', reading: 'a video', subject: 'videos' },
  audio: { tool: 'read_audio', reading: 'audio', subject: 'audio' },
  clip: { tool: 'watch_video', reading: 'a video', subject: 'videos' },
} as const

/** What a call takes from the file: its pictures, its sound, or a stretch of it encoded anew as a clip. */
export type Medium = keyof typeof WORDING

/** Settles a promise whose outcome is read elsewhere, so that waiting for it to end never throws. */
function ignoreOutcome(): void {}

/**
 * Receives a program's stdout as it arrives; returning false ends the program
 * early. A sink that has work to do with a chunk is waited for before the next
 * chunk is read.
 */
type StdoutSink = (chunk: Uint8Array) => boolean | Promise<boolean>

/** What a program reads, where its stdout goes, and how long the program may take. */
interface MediaIo {
  /**
   * What the program reads from its standard input, which is closed after the last byte. Without it the program has
   * no standard input.
   */
  input?: Uint8Array
  /** Receives stdout as it arrives. Without one, stdout is collected as bounded text. */
  sink?: StdoutSink
  /**
   * How long the program may run, in milliseconds. One still running then is stopped, and its run says so. Without
   * a bound only the end of the call stops a program.
   */
  maxMs?: number
}

/** What one finished program left behind. */
interface MediaRun {
  exitCode: number
  /** The collected stdout text; empty when stdout went to a sink. */
  text: string
  /** True when the sink ended the program early. */
  isCutShort: boolean
  /**
   * True when the program was stopped because it was still running after the time it was given. A program that
   * ended with exit code 0 as that time ran out finished its work, and is not counted as stopped.
   */
  isOverTime: boolean
  /**
   * True when the program was given input and ended before all of it had been written to it. What it then wrote
   * was made from part of its input, whatever its exit code says.
   */
  isInputCut: boolean
  /** True when the decoder refused a picture larger than the pixel bound it was given. */
  isOverPixelLimit: boolean
  /** The first line of what the program wrote to stderr, stripped of control characters and bounded; empty when it wrote nothing. */
  diagnostic: string
  /** The last line of the same, for a program that reports what went wrong after a long preamble. */
  closing: string
}

/** A program of the host that a read runs. */
export interface MediaProgram {
  /** The name it is found by and reported under. */
  name: string
  /** Where the host has it. */
  path: string
  /** True when it parses the untrusted file, and so runs under the address-space cap. */
  isConfined: boolean
}

/** The file one call reads, as the tool resolved it. */
export interface MediaSource {
  /** What the call takes from the file. */
  medium: Medium
  /** The container parser its extension selects. */
  demuxer: string
  /** The path the programs open. */
  processPath: string
  /** The backend-resolved path rendered in refusals. */
  displayPath: string
  /** Most pixels a picture of it may have. */
  maxPixels: number
}

/** What the programs of a read take from the call that runs them: its cancellation, and the session whose directory they start in. */
export type MediaCall = Pick<ToolExecution, 'signal' | 'agent'>

/** What every program of one call shares. */
export interface MediaJob {
  ctx: Context
  exec: MediaCall
  /** What the call takes from the file. */
  medium: Medium
  ffprobe: MediaProgram
  ffmpeg: MediaProgram
  /** The program and arguments that cap the address space of what follows them; empty where the host has none. */
  confinement: readonly string[]
  /** The arguments ffprobe and ffmpeg take ahead of the input. */
  guards: readonly string[]
  /** Most pixels a picture the programs decode may have. */
  maxPixels: number
  /** The file as ffmpeg addresses it. */
  input: string
  /** The container parser in use. */
  demuxer: string
  /** The backend-resolved path rendered in refusals. */
  displayPath: string
  /** `cannot read "<path>" as a video` or `… as audio`, the opening of every refusal about the file. */
  refusal: string
  /** The whole refusal of a picture over the pixel limit. */
  pixelRefusal: string
}

/**
 * The name of the tool a call belongs to, for what the tool reports of itself and not of the file.
 * @param medium - what the call takes from the file.
 * @returns `read_video`, `read_audio` or `watch_video`.
 */
export function toolName(medium: Medium): string {
  return WORDING[medium].tool
}

/**
 * The error of a call cancelled or timed out, whichever step it was at.
 * @param medium - what the call takes from the file; names the tool.
 * @returns the error to throw.
 */
export function abortedError(medium: Medium): Error {
  return new Error(`${WORDING[medium].tool} was aborted before completion (tool timeout or caller cancellation)`)
}

/**
 * Make a piece of text safe to quote to the model on one line: control and
 * format characters, which could redraw or reorder the text around the quote,
 * become spaces, and what is left is cut at a length.
 * @param text - what a program or an error said.
 * @param maxChars - the most characters kept; a longer text ends in an ellipsis.
 * @returns the text to quote.
 */
export function quotable(text: string, maxChars: number): string {
  // Counted in whole characters, so the cut never leaves half of one behind.
  const line = Array.from(text.replaceAll(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').trim())
  return line.length > maxChars ? `${line.slice(0, maxChars).join('')}…` : line.join('')
}

/** Where in its own memory a part of ffmpeg lives, as it tags a line with: `[h264 @ 000001a2b3c4d5e6]`. */
const MEMORY_ADDRESS = / @ (?:0x)?[0-9a-f]{6,}(?=\])/giu

/**
 * One line of a program's stderr, the first or the last with anything on it, safe to quote to the model. The address
 * ffmpeg tags a line with is left out: it differs from run to run and says nothing of the file.
 */
function diagnosticLine(stderr: string, from: 'first' | 'last'): string {
  const lines = stderr.split('\n').filter(candidate => candidate.trim().length > 0)
  return quotable(((from === 'first' ? lines.at(0) : lines.at(-1)) ?? '').replaceAll(MEMORY_ADDRESS, ''), DIAGNOSTIC_MAX_CHARS)
}

/**
 * What is kept of a program's stderr, from a line that is whole. Only the end of a long stderr is kept, and it then
 * opens in the middle of a line, which is no line to quote.
 * @param kept - what the subprocess service kept, and whether that lacks the start of what was written.
 * @returns the text, from its first whole line on when the start is missing and a whole line follows.
 */
function wholeLines(kept: { text: string; lossy: boolean } | undefined): string {
  if (kept === undefined) return ''
  if (!kept.lossy) return kept.text
  const rest = kept.text.slice(kept.text.indexOf('\n') + 1)
  // One line longer than what is kept leaves nothing after its break: the end of that line is all there is to quote.
  return rest.trim() === '' ? kept.text : rest
}

/**
 * Arguments ffprobe and ffmpeg share: quiet, local files only, a bounded
 * picture size, few decoder threads, one fixed container parser.
 */
function inputGuards(demuxer: string, maxPixels: number): string[] {
  return [
    '-hide_banner', '-v', 'error', '-protocol_whitelist', 'file', '-max_pixels', String(maxPixels), '-threads', DECODER_THREADS,
    // A QuickTime file can name another file as the home of a track. Following that is off in ffmpeg; this keeps it off.
    ...demuxer === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : [],
    '-f', demuxer,
  ]
}

/**
 * Find the programs a read needs and fix what all of them share.
 * @param ctx - the plugin context; the programs run through its `subprocess` service.
 * @param exec - the tool-execution context; supplies the session cwd and the abort signal.
 * @param source - the file to read and its bounds.
 * @returns the job every later step takes.
 */
export async function openMediaJob(ctx: Context, exec: ToolExecution, source: MediaSource): Promise<MediaJob> {
  const wording = WORDING[source.medium]
  const refusal = `cannot read "${source.displayPath}" as ${wording.reading}`
  let ffprobe: string
  let ffmpeg: string
  try {
    ffprobe = await ctx.subprocess.resolveExecutable('ffprobe', undefined, exec.signal)
    ffmpeg = await ctx.subprocess.resolveExecutable('ffmpeg', undefined, exec.signal)
  } catch (error: unknown) {
    // A cancelled lookup fails too, and says nothing about what is installed.
    if (exec.signal.aborted) throw abortedError(source.medium)
    throw new Error(`${refusal}: ffmpeg and ffprobe were not found on the host; install ffmpeg to read ${wording.subject}`, { cause: error })
  }
  let confinement: string[]
  try {
    confinement = [await ctx.subprocess.resolveExecutable('prlimit', undefined, exec.signal), `--as=${MEDIA_ADDRESS_SPACE_BYTES}`, '--']
  } catch {
    // `prlimit` is part of util-linux. A host without it runs the programs with the other bounds only.
    confinement = []
  }
  return {
    ctx,
    exec,
    medium: source.medium,
    ffprobe: { name: 'ffprobe', path: ffprobe, isConfined: true },
    ffmpeg: { name: 'ffmpeg', path: ffmpeg, isConfined: true },
    confinement,
    guards: inputGuards(source.demuxer, source.maxPixels),
    maxPixels: source.maxPixels,
    // `file:` keeps a path with a colon or a leading dash from being read as a protocol or an option.
    input: `file:${source.processPath}`,
    demuxer: source.demuxer,
    displayPath: source.displayPath,
    refusal,
    pixelRefusal: `${refusal}: its pictures exceed the ${source.maxPixels} pixel limit for video frames`,
  }
}

/** A job with a time of its own to end by. */
export interface TimedJob {
  /** The job to do the work under: it is cancelled when its call is, and when the time runs out. */
  job: MediaJob
  /**
   * Whether the time ran out.
   * @returns true once it has.
   */
  isOver(): boolean
  /** Drop the timer; to be called once the work is done, whatever came of it. */
  release(): void
}

/**
 * Give a job a time of its own to end by, short of the end of its call. Under
 * the job this returns, a turn that is being waited for is given up and a
 * program that is running is stopped at that instant, as a cancelled call
 * does to them, while the call itself goes on: its caller tells the two apart
 * by asking the call's own job.
 * @param job - the job of the call.
 * @param deadlineAt - the instant to end by, on the clock of `performance.now()`.
 * @returns the timed job; one whose instant is already past is over from the start.
 */
export function withDeadline(job: MediaJob, deadlineAt: number): TimedJob {
  const own = new AbortController()
  const leftMs = deadlineAt - performance.now()
  if (leftMs <= 0) own.abort()
  const timer = leftMs <= 0 ? undefined : setTimeout(() => { own.abort() }, leftMs)
  const signal = AbortSignal.any([job.exec.signal, own.signal])
  return {
    job: { ...job, exec: { ...job.exec, signal } },
    isOver: () => own.signal.aborted,
    release: () => { clearTimeout(timer) },
  }
}

/**
 * A line that work waits in, one piece at a time in the whole process,
 * whichever agent or session asked. Sibling calls already take turns, but the
 * calls of sub-agents and of other sessions overlap, and so would their
 * programs.
 */
class TurnLine {
  /** Settles once every piece of work asked for so far has ended. */
  private end: Promise<void> = Promise.resolve()

  /**
   * Do a piece of work after every piece asked for before it.
   * @param medium - what the call takes from the file; names the tool if the call is cancelled.
   * @param signal - the call's abort signal; a call cancelled while it waits gives up at once.
   * @param work - what to do once the turn comes.
   * @returns what `work` returns.
   */
  async take<T>(medium: Medium, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    if (signal.aborted) throw abortedError(medium)
    const ahead = this.end
    const turn = Promise.withResolvers<void>()
    // Whoever comes next waits for this work and for what is still ahead of it, even when this call stops waiting.
    this.end = ahead.then(() => turn.promise)
    const cancelled = Promise.withResolvers<never>()
    const onAbort = (): void => { cancelled.reject(abortedError(medium)) }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      // The tool timeout is cooperative: a call cancelled while in line has to give up at once, not when its turn comes.
      await Promise.race([ahead, cancelled.promise])
      return await work()
    } finally {
      signal.removeEventListener('abort', onAbort)
      turn.resolve()
    }
  }
}

/** The line of everything asked of ffprobe and ffmpeg. */
const mediaLine = new TurnLine()

/** The line of transcriptions. */
const speechLine = new TurnLine()

/**
 * Do the work a read has for ffprobe and ffmpeg after that of every read asked
 * for before it. Reads wait whole, not program by program: interleaved, reads
 * that coincide would all finish late together.
 * @param medium - what the call takes from the file; names the tool if the call is cancelled.
 * @param signal - the call's abort signal; a call cancelled while it waits gives up at once.
 * @param work - everything the read does with the two programs.
 * @returns what `work` returns.
 */
export function takeMediaTurn<T>(medium: Medium, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return mediaLine.take(medium, signal, work)
}

/**
 * Transcribe after every transcription asked for before this one. A line of
 * its own: a transcription takes minutes and every core it is given, and the
 * reads of videos, which take seconds, do not wait behind it.
 * @param medium - what the call takes from the file; names the tool if the call is cancelled.
 * @param signal - the call's abort signal; a call cancelled while it waits gives up at once.
 * @param work - the transcription.
 * @returns what `work` returns.
 */
export function takeSpeechTurn<T>(medium: Medium, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  return speechLine.take(medium, signal, work)
}

/**
 * Write a program its input and close it. A program that ends before it has
 * read everything fails the write; how the program ended says why, so the
 * failure is taken here instead of being thrown at the whole process, and the
 * run tells of input that was cut.
 * @param handle - the running program, spawned with a pipe for its input.
 * @param input - the bytes to write.
 */
function feedInput(handle: SubprocessHandle, input: Uint8Array): void {
  const { stdin } = handle
  if (stdin === undefined) {
    // Nothing can be written, and a program that waits for its input would never end.
    handle.terminate()
    return
  }
  stdin.on('error', ignoreOutcome)
  stdin.end(input)
}

/**
 * Wait, for a short while, until the write of a program's input has settled: it was finished, it failed, or the
 * pipe was closed.
 * @param stdin - the standard input of a program that has ended.
 * @returns once the write settled, or the time given for it was up.
 */
async function inputSettled(stdin: Writable): Promise<void> {
  if (stdin.writableFinished || stdin.destroyed) return
  const settled = Promise.withResolvers<undefined>()
  const settle = (): void => { settled.resolve(undefined) }
  const endings = ['finish', 'error', 'close'] as const
  for (const ending of endings) stdin.once(ending, settle)
  const timer = setTimeout(settle, INPUT_SETTLE_MS)
  try {
    await settled.promise
  } finally {
    clearTimeout(timer)
    for (const ending of endings) stdin.off(ending, settle)
  }
}

/**
 * Run a program to completion with a plain argv vector. Input, when there is
 * any, is written to its standard input, which is then closed. stdout is
 * collected as bounded text, or handed to a sink chunk by chunk; a sink that
 * returns false has the process terminated and sees nothing more.
 * `exec.signal` is forwarded, so the tool timeout and caller cancellation
 * terminate the process tree. A program given a time of its own is terminated
 * when that runs out, which is reported in the result and is not the end of
 * the call: the call goes on unless it was cancelled as well. It returns or
 * throws only once the process has ended, so a turn is never handed on with a
 * program still alive.
 * @param job - the guards and execution context of this call.
 * @param program - the program to run.
 * @param args - its arguments; no shell layer exists.
 * @param io - what it reads, where its stdout goes, and how long it may run.
 * @returns the exit code, the collected stdout text, a stderr excerpt, and whether the program was stopped or its
 *   input cut.
 */
export async function runMediaProgram(job: MediaJob, program: MediaProgram, args: readonly string[], io: MediaIo = {}): Promise<MediaRun> {
  const { ctx, exec } = job
  const { input, sink, maxMs } = io
  // Read anew each time: a cancellation can arrive during any of the waits below.
  const isCancelled = (): boolean => exec.signal.aborted
  if (isCancelled()) throw abortedError(job.medium)
  let handle: SubprocessHandle
  let outcome: SubprocessOutcome
  let isCutShort = false
  let isOverTime = false
  // Set from a timer, so it too is read anew each time.
  const ranOverTime = (): boolean => isOverTime
  try {
    handle = ctx.subprocess.spawn({
      argv: [...program.isConfined ? job.confinement : [], program.path, ...args],
      cwd: exec.agent?.session.header.cwd ?? process.cwd(),
      stdio: {
        stdin: input === undefined ? 'ignore' : 'pipe',
        stdout: sink === undefined ? { maxBytes: COLLECTED_OUTPUT_MAX_BYTES } : 'pipe',
        stderr: { maxBytes: MEDIA_STDERR_MAX_BYTES },
      },
      graceMs: MEDIA_GRACE_MS,
      signal: exec.signal,
    } satisfies SubprocessSpawnSpec)
    const timer = maxMs === undefined
      ? undefined
      : setTimeout(() => {
        isOverTime = true
        handle.terminate()
      }, maxMs)
    // The outcome is awaited only once the pipe is drained. A failure that settles it sooner must not go unobserved
    // meanwhile: an unhandled rejection ends the whole process, and no provider is bound to observe it itself.
    const gone = handle.done.then(ignoreOutcome, ignoreOutcome).finally(() => { clearTimeout(timer) })
    if (input !== undefined) feedInput(handle, input)
    if (sink !== undefined && handle.stdout !== undefined) {
      try {
        // Drained to the end even once cut short: an unread pipe would hold the process open.
        for await (const chunk of handle.stdout as AsyncIterable<Uint8Array>) {
          if (!isCutShort && !await sink(chunk)) {
            isCutShort = true
            handle.terminate()
          }
        }
      } catch (error: unknown) {
        // A provider may close the pipe under a terminated process: that is the stop asked for, not a failure.
        if (!isCutShort && !ranOverTime()) {
          // The pipe failed by itself, or under a cancelled call. Nothing more will be read, so the program is not
          // left running, and the failure is reported only once it is gone.
          handle.terminate()
          await gone
          throw error
        }
      }
    }
    outcome = await handle.done
  } catch (error: unknown) {
    if (isCancelled()) throw abortedError(job.medium)
    throw new Error(`${WORDING[job.medium].tool} could not run ${program.name}`, { cause: error })
  }
  // A program reads the end of its input only once the last byte was written, so one that used all of it leaves the
  // pipe finished, if not yet at the moment its exit is known. Whatever is still waiting to be written to a program
  // that ended is given up.
  if (input !== undefined && handle.stdin !== undefined) await inputSettled(handle.stdin)
  const isInputCut = input !== undefined && handle.stdin?.writableFinished !== true
  handle.stdin?.destroy()
  // A cancelled program ends like any other, with an exit code or a signal: only the signal tells them apart.
  if (isCancelled()) throw abortedError(job.medium)
  const stderr = wholeLines(handle.collected.stderr?.readFrom(0))
  return {
    // A signal kill has no exit code; any non-zero value reports the failure.
    exitCode: outcome.exitCode ?? 1,
    text: handle.collected.stdout?.readFrom(0).text ?? '',
    isCutShort,
    // A terminated program ends with a signal or with a code other than 0.
    isOverTime: ranOverTime() && outcome.exitCode !== 0,
    isInputCut,
    isOverPixelLimit: OVER_PIXEL_LIMIT.test(stderr),
    diagnostic: diagnosticLine(stderr, 'first'),
    closing: diagnosticLine(stderr, 'last'),
  }
}

/**
 * How long the file says it runs, in seconds from its container's start.
 * @param job - the container parser of this call.
 * @param probe - the duration the file states, if it states one, and its container's first timestamp.
 * @returns the stated length; undefined when the file states none.
 */
export function statedLength(job: MediaJob, probe: { statedSeconds?: number; startSeconds: number }): number | undefined {
  // Matroska states where its timeline ends, not how long it runs; the two differ in a file whose clock starts late.
  const stated = (probe.statedSeconds ?? 0) - (job.demuxer === 'matroska' ? Math.max(0, probe.startSeconds) : 0)
  return stated > 0 ? stated : undefined
}

/**
 * The refusal of a file a program could not read, with a line of the program's own error when it gave one.
 * @param job - the refusal wording of this call.
 * @param diagnostic - the line the program wrote; empty when it wrote nothing.
 * @returns the error to throw.
 */
export function unreadableError(job: MediaJob, diagnostic: string): Error {
  const kind = extname(job.displayPath).toLowerCase()
  return new Error(`${job.refusal}: it is not a readable ${kind} file${diagnostic === '' ? '' : ` (${diagnostic})`}`)
}
