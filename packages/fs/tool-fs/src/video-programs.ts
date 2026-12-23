/**
 * How `read_video` runs the host's ffprobe and ffmpeg over one file: what
 * arguments they get, what bounds them, and the three things asked of them,
 * which are the file's facts, the timestamp of every frame, and one frame as a
 * JPEG.
 *
 * The file is untrusted input to a media parser, and the programs are plain
 * `ctx.subprocess` children with no sandbox around them. The container parser
 * is fixed by the caller and ffmpeg may open nothing but local files, so a
 * playlist or script stored under a video extension is refused instead of
 * followed. What a decoder allocates follows what the file declares, not its
 * size, so the picture size and the decoder threads are bounded, one read runs
 * at a time in the whole process, and where the host has `prlimit` each
 * program's address space is capped.
 * @module @neo/tool-fs/src/video-programs
 */

import { extname } from 'node:path'
import type { Context } from '@neo/cordis'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@neo/subprocess'
import type { ToolExecution } from '@neo/tools'
import { createFrameIndex, createTimestampReader, formatSeconds, parseVideoProbe } from './video-frames.ts'
import type { FrameSample, ReadCaution, VideoProbe } from './video-frames.ts'

/** Grace period (ms) of the subprocess seam's terminate escalation. */
const MEDIA_GRACE_MS = 2_000

/** Cap on the probe's JSON; a real answer is a few hundred bytes. */
const PROBE_OUTPUT_MAX_BYTES = 64 * 1024

/** Cap on the retained stderr of either program, a diagnostic tail. */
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
 * Address space (bytes) one program may map, where the host can enforce it.
 * Twice what the heaviest ordinary file tried needed (one frame of 4K 12-bit
 * 4:4:4 HEVC: 960 MiB), and a third of what a file built to waste memory took
 * without it.
 */
const MEDIA_ADDRESS_SPACE_BYTES = 2 * 1024 * 1024 * 1024

/** How long the last frame counts as on screen when the file states neither a duration nor a frame rate. */
const UNRATED_FRAME_SECONDS = 0.001

/** Settles a promise whose outcome is read elsewhere, so that waiting for it to end never throws. */
function ignoreOutcome(): void {}

/** Receives a program's stdout as it arrives; returning false ends the program early. */
type StdoutSink = (chunk: Uint8Array) => boolean

/** What one finished program left behind. */
interface MediaRun {
  exitCode: number
  /** The collected stdout text; empty when stdout went to a sink. */
  text: string
  /** True when the sink ended the program early. */
  isCutShort: boolean
  /** True when the decoder refused a picture larger than the pixel bound it was given. */
  isOverPixelLimit: boolean
  /** One line of what the program wrote to stderr, stripped of control characters and bounded; empty when it wrote nothing. */
  diagnostic: string
}

/** The file one call reads, as the tool resolved it. */
export interface MediaSource {
  /** The container parser its extension selects. */
  demuxer: string
  /** The path the programs open. */
  processPath: string
  /** The backend-resolved path rendered in refusals. */
  displayPath: string
  /** Most pixels a picture of it may have. */
  maxPixels: number
}

/** What every program of one call shares. */
export interface MediaJob {
  ctx: Context
  exec: ToolExecution
  ffprobe: string
  ffmpeg: string
  /** The program and arguments that cap the address space of what follows them; empty where the host has none. */
  confinement: readonly string[]
  /** The arguments both programs take ahead of the input. */
  guards: readonly string[]
  /** The file as ffmpeg addresses it. */
  input: string
  /** The container parser in use. */
  demuxer: string
  /** The backend-resolved path rendered in refusals. */
  displayPath: string
  /** `cannot read "<path>" as a video`, the opening of every refusal about the file. */
  refusal: string
  /** The whole refusal of a picture over the pixel limit. */
  pixelRefusal: string
}

/** The frames to decode for a read, and whether listing them went cleanly. */
export interface FrameSampling {
  /** The distinct frames on screen at the sampled instants, in ascending order; empty when the video lists none. */
  samples: FrameSample[]
  /** Set when ffprobe complained while listing a file it still read to the end. */
  caution?: ReadCaution
}

/**
 * The error of a call cancelled or timed out, whichever step it was at.
 * @returns the error to throw.
 */
export function abortedError(): Error {
  return new Error('read_video was aborted before completion (tool timeout or caller cancellation)')
}

/** One line of a program's stderr, safe to quote to the model. */
function diagnosticLine(stderr: string): string {
  const firstLine = stderr.split('\n').find(candidate => candidate.trim().length > 0) ?? ''
  // Control and format characters could redraw or reorder the text around the quote.
  // Counted in whole characters, so the cut never leaves half of one behind.
  const line = Array.from(firstLine.replaceAll(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').trim())
  return line.length > DIAGNOSTIC_MAX_CHARS ? `${line.slice(0, DIAGNOSTIC_MAX_CHARS).join('')}…` : line.join('')
}

/**
 * Arguments shared by both programs: quiet, local files only, a bounded picture
 * size, few decoder threads, one fixed container parser.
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
  const refusal = `cannot read "${source.displayPath}" as a video`
  let ffprobe: string
  let ffmpeg: string
  try {
    ffprobe = await ctx.subprocess.resolveExecutable('ffprobe', undefined, exec.signal)
    ffmpeg = await ctx.subprocess.resolveExecutable('ffmpeg', undefined, exec.signal)
  } catch (error: unknown) {
    // A cancelled lookup fails too, and says nothing about what is installed.
    if (exec.signal.aborted) throw abortedError()
    throw new Error(`${refusal}: ffmpeg and ffprobe were not found on the host; install ffmpeg to read videos`, { cause: error })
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
    ffprobe,
    ffmpeg,
    confinement,
    guards: inputGuards(source.demuxer, source.maxPixels),
    // `file:` keeps a path with a colon or a leading dash from being read as a protocol or an option.
    input: `file:${source.processPath}`,
    demuxer: source.demuxer,
    displayPath: source.displayPath,
    refusal,
    pixelRefusal: `${refusal}: its pictures exceed the ${source.maxPixels} pixel limit for video frames`,
  }
}

/**
 * Settles once every read asked for so far has ended. Each read waits for it,
 * so the media programs of one read run at a time in the whole process,
 * whichever agent or session asked.
 */
let lineEnd: Promise<void> = Promise.resolve()

/**
 * Do the media work of one read after that of every read asked for before it.
 * Sibling calls already take turns, but the calls of sub-agents and of other
 * sessions overlap, and so would their decoders. Reads wait whole, not program
 * by program: interleaved, reads that coincide would all finish late together.
 * @param signal - the call's abort signal; a call cancelled while it waits gives up at once.
 * @param work - everything the read does with the media programs.
 * @returns what `work` returns.
 */
export async function takeMediaTurn<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw abortedError()
  const ahead = lineEnd
  const turn = Promise.withResolvers<void>()
  // Whoever comes next waits for this read and for those still ahead of it, even when this call stops waiting.
  lineEnd = ahead.then(() => turn.promise)
  const cancelled = Promise.withResolvers<never>()
  const onAbort = (): void => { cancelled.reject(abortedError()) }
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

/**
 * Run ffprobe or ffmpeg to completion with a plain argv vector. stdout is
 * collected as bounded text, or handed to `sink` chunk by chunk; a sink that
 * returns false has the process terminated and sees nothing more.
 * `exec.signal` is forwarded, so the tool timeout and caller cancellation
 * terminate the process tree. It returns or throws only once the process has
 * ended, so the read's turn is never handed on with a program still alive.
 * @param job - the programs, guards and execution context of this call.
 * @param program - which of the two to run.
 * @param args - its arguments; no shell layer exists.
 * @param sink - receives stdout as it arrives, or undefined to collect stdout as text.
 * @returns the exit code, the collected stdout text, and a stderr excerpt.
 */
async function runMediaProgram(job: MediaJob, program: 'ffprobe' | 'ffmpeg', args: readonly string[], sink?: StdoutSink): Promise<MediaRun> {
  const { ctx, exec } = job
  // Read anew each time: a cancellation can arrive during any of the waits below.
  const isCancelled = (): boolean => exec.signal.aborted
  if (isCancelled()) throw abortedError()
  let handle: SubprocessHandle
  let outcome: SubprocessOutcome
  let isCutShort = false
  try {
    handle = ctx.subprocess.spawn({
      argv: [...job.confinement, job[program], ...args],
      cwd: exec.agent?.session.header.cwd ?? process.cwd(),
      stdio: {
        stdin: 'ignore',
        stdout: sink === undefined ? { maxBytes: PROBE_OUTPUT_MAX_BYTES } : 'pipe',
        stderr: { maxBytes: MEDIA_STDERR_MAX_BYTES },
      },
      graceMs: MEDIA_GRACE_MS,
      signal: exec.signal,
    } satisfies SubprocessSpawnSpec)
    // The outcome is awaited only once the pipe is drained. A failure that settles it sooner must not go unobserved
    // meanwhile: an unhandled rejection ends the whole process, and no provider is bound to observe it itself.
    const gone = handle.done.then(ignoreOutcome, ignoreOutcome)
    if (sink !== undefined && handle.stdout !== undefined) {
      try {
        // Drained to the end even once cut short: an unread pipe would hold the process open.
        for await (const chunk of handle.stdout as AsyncIterable<Uint8Array>) {
          if (!isCutShort && !sink(chunk)) {
            isCutShort = true
            handle.terminate()
          }
        }
      } catch (error: unknown) {
        // A provider may close the pipe under a terminated process: that is the cut asked for, not a failure.
        if (!isCutShort) {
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
    if (isCancelled()) throw abortedError()
    throw new Error(`read_video could not run ${program}`, { cause: error })
  }
  // A cancelled program ends like any other, with an exit code or a signal: only the signal tells them apart.
  if (isCancelled()) throw abortedError()
  const stderr = handle.collected.stderr?.readFrom(0).text ?? ''
  return {
    // A signal kill has no exit code; any non-zero value reports the failure.
    exitCode: outcome.exitCode ?? 1,
    text: handle.collected.stdout?.readFrom(0).text ?? '',
    isCutShort,
    isOverPixelLimit: OVER_PIXEL_LIMIT.test(stderr),
    diagnostic: diagnosticLine(stderr),
  }
}

/** The refusal of a file a program could not read, with a line of the program's own error when it gave one. */
function unreadableError(job: MediaJob, run: MediaRun): Error {
  const kind = extname(job.displayPath).toLowerCase()
  return new Error(`${job.refusal}: it is not a readable ${kind} file${run.diagnostic === '' ? '' : ` (${run.diagnostic})`}`)
}

/**
 * Ask ffprobe what the file holds.
 * @param job - the programs, guards and refusal wording of this call.
 * @returns the facts of the first video stream, the stated duration and the container's start time.
 */
export async function probeVideo(job: MediaJob): Promise<VideoProbe> {
  const probe = await runMediaProgram(job, 'ffprobe', [
    ...job.guards,
    '-show_entries', 'format=duration,start_time:stream=codec_type,codec_name,width,height,avg_frame_rate,duration:stream_side_data=rotation',
    '-of', 'json', job.input,
  ])
  // Some decoders fail the probe over the bound; others let it finish with no picture size.
  if (probe.isOverPixelLimit) throw new Error(job.pixelRefusal)
  if (probe.exitCode !== 0) throw unreadableError(job, probe)
  return parseVideoProbe(probe.text, job.displayPath)
}

/**
 * Hand over the timestamp of every frame of the first video stream, in the
 * order the file stores them. Nothing is decoded, and the list is consumed as
 * it arrives.
 * @param job - the programs, guards and refusal wording of this call.
 * @param startSeconds - the container's first timestamp.
 * @param onFrame - receives each frame timestamp, in seconds from the start of the video.
 * @returns what ffprobe wrote to stderr although it read the file to the end; empty when it wrote nothing.
 */
async function listFrameTimes(job: MediaJob, startSeconds: number, onFrame: (frameSeconds: number) => void): Promise<string> {
  const reader = createTimestampReader(startSeconds, onFrame)
  const listing = await runMediaProgram(job, 'ffprobe', [
    ...job.guards, '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,dts_time', '-of', 'csv=p=0', job.input,
  ], (chunk) => {
    reader.push(chunk)
    return true
  })
  if (listing.exitCode !== 0) throw unreadableError(job, listing)
  reader.end()
  return listing.diagnostic
}

/**
 * How long the video runs, in seconds from the container's start.
 * @param job - the programs, guards and refusal wording of this call.
 * @param probe - what the probe established.
 * @returns the stated duration, or the one its frames show when the file states none.
 */
export async function videoLength(job: MediaJob, probe: VideoProbe): Promise<number> {
  // Matroska states where its timeline ends, not how long it runs; the two differ in a file whose clock starts late.
  const stated = (probe.statedSeconds ?? 0) - (job.demuxer === 'matroska' ? Math.max(0, probe.startSeconds) : 0)
  if (stated > 0) return stated
  // A file written to a pipe, as a browser's recorder writes it, states no duration: its frames show how far it goes.
  let last = Number.NEGATIVE_INFINITY
  await listFrameTimes(job, probe.startSeconds, (frameSeconds) => {
    if (frameSeconds > last) last = frameSeconds
  })
  // The last frame stays on screen for one frame interval, or for an instant when the file states no rate either.
  const measured = last + (probe.stream.frameRate === undefined ? UNRATED_FRAME_SECONDS : 1 / probe.stream.frameRate)
  if (!(measured > 0)) throw new Error(`${job.refusal}: its duration could not be determined`)
  return Math.round(measured * 1000) / 1000
}

/**
 * Find the frame on screen at each instant, in one pass over the timestamps of
 * every frame.
 * @param job - the programs, guards and refusal wording of this call.
 * @param startSeconds - the container's first timestamp.
 * @param instants - the sampled instants in ascending order, in seconds from the start of the video.
 * @returns the distinct frames to grab, and what the pass complained about, if anything.
 */
export async function sampleFrames(job: MediaJob, startSeconds: number, instants: readonly number[]): Promise<FrameSampling> {
  const index = createFrameIndex(instants)
  let lastFrameSeconds = Number.NEGATIVE_INFINITY
  const complaint = await listFrameTimes(job, startSeconds, (frameSeconds) => {
    index.add(frameSeconds)
    if (frameSeconds > lastFrameSeconds) lastFrameSeconds = frameSeconds
  })
  const samples = index.samples()
  // Without a single frame there is nothing to caution about: the read is refused.
  return { samples, ...complaint === '' || samples.length === 0 ? {} : { caution: { complaint, lastFrameSeconds } } }
}

/**
 * Decode one frame as a JPEG no wider than `width`.
 * @param job - the programs, guards and refusal wording of this call.
 * @param sample - the frame to decode, by its own timestamp.
 * @param width - the widest the JPEG may be; a narrower video is not enlarged.
 * @param maxBytes - the most bytes one image may have; a larger frame is refused.
 * @returns the JPEG bytes; empty when the decoder produced no picture at that timestamp.
 */
export async function grabFrame(job: MediaJob, sample: FrameSample, width: number, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let size = 0
  // Seeking to a frame's own timestamp decodes up to that frame and returns it. One thread each for the filter and the encoder.
  const grab = await runMediaProgram(job, 'ffmpeg', [
    '-nostdin', '-filter_threads', '1', ...job.guards, '-ss', Math.max(0, sample.frameSeconds).toFixed(6), '-i', job.input,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-frames:v', '1',
    '-vf', `scale=w='min(${width},iw)':h=-2`,
    '-threads', '1', '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1',
  ], (chunk) => {
    size += chunk.byteLength
    if (size > maxBytes) return false
    chunks.push(chunk)
    return true
  })
  if (grab.isOverPixelLimit) throw new Error(job.pixelRefusal)
  const at = formatSeconds(sample.atSeconds)
  if (grab.isCutShort) {
    throw new Error(`${job.refusal}: the frame at ${at} is larger than the ${maxBytes} bytes this deployment accepts for one image; ask for a smaller width`)
  }
  if (grab.exitCode !== 0) {
    throw new Error(`${job.refusal}: the frame at ${at} could not be decoded${grab.diagnostic === '' ? '' : ` (${grab.diagnostic})`}`)
  }
  return Buffer.concat(chunks)
}
