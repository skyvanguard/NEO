/**
 * The model-facing `read_audio` tool: writes down what is said in an audio or
 * video file with the host's ffmpeg and a speech recognizer, so a model can
 * follow a recording it cannot hear. The transcript is text, so the tool asks
 * nothing of the model route and stores nothing.
 *
 * This module owns the tool: its arguments, the gates that run before any
 * process, and the envelope. `audio-speech.ts` transcribes the stretch one
 * call covers, which `read_video` does as well, `audio-programs.ts` asks the
 * programs for what that needs, `media-programs.ts` runs and bounds them,
 * `audio-scratch.ts` keeps the sound between them, and `audio-transcript.ts`
 * reads what they print.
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
import { findRecognizer } from './audio-programs.ts'
import { noSoundLine, noSpeechLine, readSpeech, speechTimeoutMs, TRANSCRIPT_SCHEMA, transcriptLine } from './audio-speech.ts'
import type { SpeechOptions, SpeechRead } from './audio-speech.ts'
import { roundSeconds } from './audio-transcript.ts'
import { openMediaJob } from './media-programs.ts'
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

/** Seconds of sound one call transcribes when the deployment names no other bound. */
export const AUDIO_DEFAULT_MAX_SECONDS = 600

/** Threads the recognizer uses when the deployment names no other count. */
export const AUDIO_DEFAULT_THREADS = 4

/** Most seconds of sound a deployment may have one call transcribe. */
export const AUDIO_MAX_SECONDS = 3600

/** The canonical outcome declared by the `read_audio` output schema. */
export interface AudioReadValue extends SpeechRead {
  path: string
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
  const said = segments.length === 0
    ? noSpeechLine(range)
    : `What is said from ${stretch}, each line at the second it starts:\n${segments.map(transcriptLine).join('\n')}`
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
 * Register the `read_audio` tool into the given context. The composing plugin
 * owns the gate: `src/index.ts` calls this inside `ctx.inject(['subprocess'], …)`
 * and only for a deployment that configured a speech recognizer, so the tool
 * exists only while a transcription can be run.
 * @param ctx - the registration scope; execution uses its `fs` and `subprocess` services.
 * @param options - the recognizer and the bound the deployment fixed.
 */
export function applyReadAudioTool(ctx: Context, options: SpeechOptions): void {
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
          ...TRANSCRIPT_SCHEMA,
          nextStart: { type: 'number' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatAudioReadOutput(value) }],
    },
    timeoutMs: speechTimeoutMs(maxSeconds),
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
