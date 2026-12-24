/**
 * The model-facing `read_audio` tool: writes down what is said in an audio or
 * video file with the host's ffmpeg and a speech recognizer, so a model can
 * follow a recording it cannot hear. The transcript is text, so the tool asks
 * nothing of the model route and stores nothing.
 *
 * This module owns the tool: its arguments, the gates that run before any
 * process, the stretch one call covers, and the envelope. `audio-programs.ts`
 * asks the programs for what a read needs, `media-programs.ts` runs and bounds
 * them, `audio-scratch.ts` keeps the sound between them, and
 * `audio-transcript.ts` reads what they print.
 *
 * Times are seconds from the start of the recording, the clock `read_video`
 * samples its frames on, so a line of the transcript and a frame can be put
 * side by side.
 * @module @neo/tool-fs/src/read-audio
 */

import { extname } from 'node:path'
import type { Context } from '@neo/cordis'
import { defineTool } from '@neo/tools'
import type { GenericCallView } from '@neo/tools'
import type {} from '@neo/fs'
import { extractSpeech, findRecognizer, openSpeechScratch, probeAudio, transcribeSpeech } from './audio-programs.ts'
import type { Recognizer, Transcriber } from './audio-programs.ts'
import type { SpeechScratch } from './audio-scratch.ts'
import { coveredStretch, resumePoint, roundSeconds, withinStretch } from './audio-transcript.ts'
import type { AudioFacts, TranscriptSegment } from './audio-transcript.ts'
import { openMediaJob, statedLength, takeMediaTurn, takeSpeechTurn } from './media-programs.ts'
import type { MediaJob } from './media-programs.ts'
import { resolveRegularReadTarget } from './read-target.ts'
import { VIDEO_MAX_PIXELS } from './read-video.ts'
import { formatSeconds } from './video-frames.ts'

/**
 * Extensions `read_audio` accepts, each with the one container parser ffmpeg is
 * allowed to use for it: the audio formats, and the video containers
 * `read_video` takes. Forcing the parser is what keeps a playlist renamed to
 * `.mp3` from being followed to other files. The composer names this tool in
 * the note of a file with one of these extensions (`document-classify.ts` of
 * `@neo/ui-conversation`): the two lists go together.
 */
const AUDIO_DEMUXERS: Readonly<Record<string, string>> = {
  '.mp3': 'mp3',
  '.wav': 'wav',
  '.flac': 'flac',
  '.ogg': 'ogg',
  '.oga': 'ogg',
  '.opus': 'ogg',
  '.m4a': 'mov',
  '.aac': 'aac',
  '.mp4': 'mov',
  '.m4v': 'mov',
  '.mov': 'mov',
  '.mkv': 'matroska',
  '.webm': 'matroska',
  '.avi': 'avi',
}

/**
 * Parsers that work the length out from the bit rate when the file has no
 * header that states it: an MP3 of varying bit rate without one said 227
 * seconds and ran 300. What these state is shown as approximate and decides
 * nothing; for them the end of a recording is where its sound runs out.
 */
const ESTIMATING_DEMUXERS: ReadonlySet<string> = new Set(['mp3', 'aac'])

/** Seconds of sound one call transcribes when the deployment names no other bound. */
export const AUDIO_DEFAULT_MAX_SECONDS = 600

/** Threads the recognizer uses when the deployment names no other count. */
export const AUDIO_DEFAULT_THREADS = 4

/** Most seconds of sound a deployment may have one call transcribe. */
export const AUDIO_MAX_SECONDS = 3600

/**
 * Cooperative tool-call budget (ms) per second of sound one call may
 * transcribe: half a second, and never under five minutes in all. Ten minutes
 * of sound took 50 seconds to transcribe on eight threads of the reference
 * host and 69 on four; the rest is for the wait behind another transcription.
 */
const AUDIO_TIMEOUT_MS_PER_SECOND = 500

/** The least the cooperative tool-call budget is (ms). */
export const AUDIO_MIN_TIMEOUT_MS = 300_000

/** The canonical outcome declared by the `read_audio` output schema. */
export interface AudioReadValue {
  path: string
  audio: AudioFacts
  /** The stretch of the recording the transcript covers. */
  range: { startSeconds: number; endSeconds: number }
  /** The stretches of speech found in it, in order; empty when it holds none. */
  segments: TranscriptSegment[]
  /**
   * From where on, in seconds, the file gave no sound for the rest of the stretch:
   * its sound track holds none there, or the file is cut short. Absent when sound came for all of it.
   */
  noSoundFrom?: number
  /** Where to start the next call from; set when the recording goes on past the stretch covered. */
  nextStart?: number
}

/** What the deployment fixes for the tool. */
export interface ReadAudioOptions {
  transcriber: Transcriber
  /** Most seconds of sound one call transcribes. */
  maxSeconds: number
}

/** Validated `read_audio` arguments after defaulting. */
interface AudioRequest {
  demuxer: string
  start: number
  end: number | undefined
}

/** The `read_audio` arguments as the tool runtime hands them over. */
interface AudioArgs {
  file_path: string
  start?: number
  end?: number
}

/**
 * Map a model-supplied path to the container parser its extension selects.
 * @param filePath - the raw `file_path` argument (not yet resolved).
 * @returns the ffmpeg demuxer name, or undefined when the path does not claim a supported recording.
 */
export function audioDemuxerForPath(filePath: string): string | undefined {
  return AUDIO_DEMUXERS[extname(filePath).toLowerCase()]
}

/** How many channels a stream has, in the words a person would use. */
function channelsText(channels: number): string {
  if (channels === 1) return 'mono'
  return channels === 2 ? 'stereo' : `${channels} channels`
}

/** The line that says the file gave no sound for the end of the stretch; empty when sound came for all of it. */
function noSoundLine(value: AudioReadValue): string {
  const { noSoundFrom, range } = value
  if (noSoundFrom === undefined) return ''
  const stretch = `${formatSeconds(noSoundFrom)} to ${formatSeconds(range.endSeconds)}`
  return `\nThe file gave no sound from ${stretch}: its sound track has none there, or the file is cut short.`
}

/** The line that says where to go on from, for a call that stopped at its bound; empty for one that did not. */
function goOnLine(value: AudioReadValue): string {
  const { audio, nextStart } = value
  if (nextStart === undefined) return ''
  // Without a length to rely on that says otherwise, the recording may end right where the call stopped.
  const isStated = audio.durationSeconds !== undefined && audio.isDurationEstimate !== true && audio.durationSeconds > nextStart
  return `\nThe recording ${isStated ? 'goes' : 'may go'} on past ${formatSeconds(nextStart)}: call again with start ${nextStart} for what follows.`
}

/**
 * Format a transcript as the model-facing envelope.
 * @param value - the canonical outcome of the read.
 * @returns the envelope: the facts of the sound, then what is said, one line per stretch of speech.
 */
export function formatAudioReadOutput(value: AudioReadValue): string {
  const { audio, range, segments } = value
  const rate = audio.sampleRate === undefined ? '' : `, ${audio.sampleRate} Hz`
  const channels = audio.channels === undefined ? '' : `, ${channelsText(audio.channels)}`
  const about = audio.isDurationEstimate === true ? 'about ' : ''
  const length = audio.durationSeconds === undefined ? '' : `, ${about}${formatSeconds(audio.durationSeconds)}`
  const stretch = `${formatSeconds(range.startSeconds)} to ${formatSeconds(range.endSeconds)}`
  const lines = segments.map(segment => `[${Number(segment.startSeconds.toFixed(1))}] ${segment.text}`)
  const said = lines.length === 0
    ? `No speech was found from ${stretch}.`
    : `What is said from ${stretch}, each line at the second it starts:\n${lines.join('\n')}`
  return `<path>${value.path}</path>
<type>audio</type>
<content>
${audio.codec} audio${rate}${channels}${length}
${said}${noSoundLine(value)}${goOnLine(value)}
</content>`
}

/**
 * Validate the value constraints the schema DSL does not express, before any I/O.
 * The tool runtime has already refused non-finite numbers.
 * @param args - the arguments of the call.
 */
function parseAudioArgs(args: AudioArgs): AudioRequest {
  if (args.file_path.trim().length === 0) throw new Error('file_path must be a non-empty string')
  const demuxer = audioDemuxerForPath(args.file_path)
  if (demuxer === undefined) {
    throw new Error(`cannot read "${args.file_path}": read_audio only accepts MP3/WAV/FLAC/OGG/OGA/Opus/M4A/AAC and MP4/M4V/MOV/MKV/WebM/AVI paths`)
  }
  const start = args.start ?? 0
  if (start < 0) throw new Error('start must be a number of seconds, zero or more')
  // To the millisecond, the finest the programs take: a stretch shorter than that is no stretch.
  if (args.end !== undefined && roundSeconds(args.end) <= roundSeconds(start)) {
    throw new Error('end must be a number of seconds, more than start')
  }
  return { demuxer, start, end: args.end }
}

/**
 * Why a read that got no sound has nothing to give.
 * @param start - where the call started, in seconds.
 * @param statedSeconds - how long the file says it runs, when what it says can be relied on.
 * @returns the reason: the start is past the end the file states, or the file is silent from there on.
 */
function noSoundReason(start: number, statedSeconds: number | undefined): string {
  return statedSeconds !== undefined && start >= statedSeconds
    ? `start (${formatSeconds(start)}) is at or past its end (${formatSeconds(statedSeconds)})`
    : `it holds no sound at or after ${formatSeconds(start)}`
}

/**
 * Probe the file and keep the stretch to transcribe in the scratch file.
 * @param job - the programs, guards and refusal wording of this call.
 * @param scratch - the file to keep the stretch in.
 * @param request - the validated arguments.
 * @param stretchSeconds - the most the stretch may last.
 * @returns the facts of the sound and how many seconds of the recording were kept.
 */
async function hearStretch(
  job: MediaJob, scratch: SpeechScratch, request: AudioRequest, stretchSeconds: number,
): Promise<{ audio: AudioFacts; heardSeconds: number }> {
  const probe = await probeAudio(job)
  const length = statedLength(job, probe)
  const isEstimate = ESTIMATING_DEMUXERS.has(job.demuxer)
  const audio: AudioFacts = {
    ...probe.stream,
    ...length === undefined ? {} : { durationSeconds: length, ...isEstimate ? { isDurationEstimate: true } : {} },
  }
  // The stated length never shortens what is asked of ffmpeg, nor refuses a start: a file can run past the length it
  // states, and ffmpeg stops by itself where the sound runs out.
  return { audio, heardSeconds: await extractSpeech(job, scratch, request.start, stretchSeconds) }
}

/**
 * Everything a read does with the programs: probe the file, keep the stretch
 * to transcribe in a scratch file, and have the recognizer write down what is
 * said in it.
 * @param job - the programs, guards and refusal wording of this call.
 * @param recognizer - the recognizer and its arguments.
 * @param request - the validated arguments.
 * @param maxSeconds - the most seconds of sound one call transcribes.
 * @returns the facts of the sound, the stretch covered and what is said in it.
 */
async function readSpeech(
  job: MediaJob, recognizer: Recognizer, request: AudioRequest, maxSeconds: number,
): Promise<Omit<AudioReadValue, 'path'>> {
  const { signal } = job.exec
  // How far the caller wants to go: to `end`, or as far as the recording turns out to go.
  const askedSeconds = (request.end ?? Number.POSITIVE_INFINITY) - request.start
  const stretchSeconds = Math.min(askedSeconds, maxSeconds)
  const scratch = await openSpeechScratch(stretchSeconds)
  try {
    // ffprobe and ffmpeg wait their turn with the reads of videos; they are done in a second or two.
    const { audio, heardSeconds } = await takeMediaTurn('audio', signal, () => hearStretch(job, scratch, request, stretchSeconds))
    const statedSeconds = audio.isDurationEstimate === true ? undefined : audio.durationSeconds
    const covered = coveredStretch({ startSeconds: request.start, askedSeconds, maxSeconds, heardSeconds, statedSeconds })
    if (covered === undefined) throw new Error(`${job.refusal}: ${noSoundReason(request.start, statedSeconds)}`)
    const { endSeconds, noSoundFromSeconds } = covered
    // One transcription at a time in the whole process: it takes every thread it is given, for as long as a minute.
    // A stretch no sound came out of is not worth the wait.
    const said = heardSeconds > 0
      ? await takeSpeechTurn('audio', signal, () => transcribeSpeech(job, recognizer, scratch, request.start))
      : []
    const segments = withinStretch(said, endSeconds)
    const noSound = noSoundFromSeconds === undefined ? {} : { noSoundFrom: noSoundFromSeconds }
    if (!covered.goesOn) return { audio, range: { startSeconds: request.start, endSeconds }, segments, ...noSound }
    const nextStart = resumePoint(segments, request.start, endSeconds)
    return {
      audio,
      range: { startSeconds: request.start, endSeconds: nextStart },
      // The line left open at the bound is the first one of the next call.
      segments: nextStart === endSeconds ? segments : segments.slice(0, -1),
      ...noSound,
      nextStart,
    }
  } finally {
    await scratch.remove()
  }
}

/**
 * Register the `read_audio` tool into the given context. The composing plugin
 * owns the gate: `src/index.ts` calls this inside `ctx.inject(['subprocess'], …)`
 * and only for a deployment that configured a speech recognizer, so the tool
 * exists only while a transcription can be run.
 * @param ctx - the registration scope; execution uses its `fs` and `subprocess` services.
 * @param options - the recognizer and the bound the deployment fixed.
 */
export function applyReadAudioTool(ctx: Context, options: ReadAudioOptions): void {
  const { transcriber, maxSeconds } = options
  ctx.tools.register(defineTool({
    name: 'read_audio',
    description: `Hear what is said in an MP3/WAV/FLAC/OGG/Opus/M4A/AAC recording or in the sound of an MP4/M4V/MOV/MKV/WebM/AVI video: returns a transcript, each line at the second it starts, on the same clock read_video samples frames on. One call covers up to ${maxSeconds} seconds from start and says where to go on from. Only speech is written down; music and other sounds are not described. Requires ffmpeg and a speech recognizer on the host.`,
    parameters: {
      file_path: { type: 'string', required: true, description: 'Path to the audio or video file, resolved by the filesystem backend.' },
      start: { type: 'number', description: 'Where to start listening, in seconds. Defaults to 0.' },
      end: { type: 'number', description: `Where to stop, in seconds. Defaults to the end of the recording, or to ${maxSeconds} seconds after start when that comes first.` },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          audio: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              codec: { type: 'string', required: true },
              sampleRate: { type: 'number' },
              channels: { type: 'integer' },
              durationSeconds: { type: 'number' },
              isDurationEstimate: { type: 'boolean' },
            },
          },
          range: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              startSeconds: { type: 'number', required: true },
              endSeconds: { type: 'number', required: true },
            },
          },
          segments: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                startSeconds: { type: 'number', required: true },
                endSeconds: { type: 'number', required: true },
                text: { type: 'string', required: true },
              },
            },
          },
          noSoundFrom: { type: 'number' },
          nextStart: { type: 'number' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatAudioReadOutput(value) }],
    },
    timeoutMs: Math.max(AUDIO_MIN_TIMEOUT_MS, maxSeconds * AUDIO_TIMEOUT_MS_PER_SECOND),
    // Not declared concurrency-safe: sibling calls would only wait for each other inside `takeSpeechTurn`.
    async execute(args, exec) {
      // Every gate runs before any filesystem or process I/O.
      const request = parseAudioArgs(args)
      const { target } = await resolveRegularReadTarget(ctx, exec, args.file_path)
      const job = await openMediaJob(ctx, exec, {
        medium: 'audio',
        demuxer: request.demuxer,
        processPath: ctx.fs.processPath(target),
        displayPath: target.displayPath,
        // A video is probed with its pictures, though none is decoded; the bound of `read_video` holds for them.
        maxPixels: VIDEO_MAX_PIXELS,
      })
      const recognizer = await findRecognizer(job, transcriber)
      const value: AudioReadValue = { path: target.displayPath, ...await readSpeech(job, recognizer, request, maxSeconds) }
      return value
    },
    // Pure display: a generic card in the read family with a follow-along location on the recording.
    presentCall(args): GenericCallView {
      return {
        card: 'generic',
        title: `Read audio ${args.file_path}`,
        kind: 'read',
        locations: [{ path: args.file_path }],
      }
    },
  }))
}
