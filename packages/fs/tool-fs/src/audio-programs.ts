/**
 * What a transcription asks of the host's programs over one file, for
 * `read_audio` and for the range a `read_video` samples: the facts of its
 * sound from ffprobe, a stretch of it as plain 16 kHz mono from ffmpeg, and
 * the words in that stretch from the speech recognizer.
 * `media-programs.ts` finds ffprobe and ffmpeg, bounds them and runs them, and
 * `audio-scratch.ts` keeps the stretch in a file between the two programs that
 * handle it. Only ffprobe and ffmpeg see the untrusted file; the recognizer
 * sees the samples ffmpeg decoded.
 * @module @neo/tool-fs/src/audio-programs
 */

import { SPEECH_SAMPLE_RATE, SpeechScratch } from './audio-scratch.ts'
import { parseAudioProbe, parseTranscript } from './audio-transcript.ts'
import type { AudioProbe, TranscriptSegment } from './audio-transcript.ts'
import { abortedError, runMediaProgram, toolName, unreadableError } from './media-programs.ts'
import type { MediaJob, MediaProgram } from './media-programs.ts'
import { formatSeconds } from './video-frames.ts'

/**
 * How sure the voice detector has to be that a stretch holds speech. At the
 * recognizer's default of 0.5 quiet speakers were dropped whole: three
 * sentences of a five-minute English sample, 15 words in 100 wrong. At 0.1
 * none was, 5 in 100 wrong, and silence, noise, tones and a choir still gave
 * no text.
 */
const SPEECH_THRESHOLD = '0.1'

/**
 * Seconds of silence added after the stretch. The recognizer writes down a
 * stretch of speech once the voice detector hears it end, and a stretch still
 * open where the sound stops is dropped: without the silence, a recording cut
 * in the middle of a sentence lost its last 14 seconds.
 */
const CLOSING_SILENCE_SECONDS = 2

/** Seconds of sound a scratch file takes beyond what is asked of ffmpeg, before ffmpeg is stopped. */
const SCRATCH_MARGIN_SECONDS = 1

/**
 * The shortest stretch asked of ffmpeg, the finest its argument states. A
 * shorter one would be written as zero, which ffmpeg reads as no limit at all.
 */
const SHORTEST_STRETCH_SECONDS = 0.001

/** Most bytes of transcript one call reads; ten minutes of fast speech are under 20 KiB. */
const TRANSCRIPT_MAX_BYTES = 1024 * 1024

/** Speech recognition as the deployment configured it. */
export interface Transcriber {
  /** `sherpa-onnx-vad-with-offline-asr` on the host: a name on `PATH` or an absolute path. */
  program: string
  /** Directory of the recognizer model: `tokens.txt` and the `encoder`, `decoder` and `joiner` `.int8.onnx` files. */
  model: string
  /** Path of the voice-activity model. */
  vadModel: string
  /** Threads the recognizer may use. */
  threads: number
}

/** The recognizer of one call, found on the host. */
export interface Recognizer {
  program: MediaProgram
  /** Its arguments ahead of the file it reads. */
  args: readonly string[]
}

/**
 * Refuse to start anything under a job whose call is cancelled or whose time has run out.
 * @param job - the job about to be worked under.
 */
function refuseIfOver(job: MediaJob): void {
  if (job.exec.signal.aborted) throw abortedError(job.medium)
}

/**
 * Find the recognizer and fix its arguments. Under a job whose call is
 * cancelled, or whose time has run out, nothing is looked for.
 * @param job - the execution context and refusal wording of this call.
 * @param transcriber - speech recognition as the deployment configured it.
 * @returns the program and the arguments it takes ahead of the file.
 */
export async function findRecognizer(job: MediaJob, transcriber: Transcriber): Promise<Recognizer> {
  const { ctx, exec } = job
  refuseIfOver(job)
  let path: string
  try {
    path = await ctx.subprocess.resolveExecutable(transcriber.program, undefined, exec.signal)
  } catch (error: unknown) {
    // A cancelled lookup fails too, and says nothing about what is installed.
    if (exec.signal.aborted) throw abortedError(job.medium)
    throw new Error(`${job.refusal}: the speech recognizer "${transcriber.program}" was not found on the host`, { cause: error })
  }
  return {
    // It reads the samples ffmpeg decoded, never the untrusted file, and it cannot run under the cap meant for the
    // programs that do: it maps more than that for its models.
    program: { name: transcriber.program, path, isConfined: false },
    args: [
      `--silero-vad-model=${transcriber.vadModel}`, `--silero-vad-threshold=${SPEECH_THRESHOLD}`,
      `--tokens=${transcriber.model}/tokens.txt`, `--encoder=${transcriber.model}/encoder.int8.onnx`,
      `--decoder=${transcriber.model}/decoder.int8.onnx`, `--joiner=${transcriber.model}/joiner.int8.onnx`,
      '--model-type=nemo_transducer', `--num-threads=${transcriber.threads}`,
    ],
  }
}

/**
 * Ask ffprobe what sound the file holds.
 * @param job - the programs, guards and refusal wording of this call.
 * @returns the facts of the first audio stream, the stated duration and the container's start time.
 */
export async function probeAudio(job: MediaJob): Promise<AudioProbe> {
  const probe = await runMediaProgram(job, job.ffprobe, [
    ...job.guards,
    '-show_entries', 'format=duration,start_time:stream=codec_type,codec_name,sample_rate,channels,duration',
    '-of', 'json', job.input,
  ])
  // A video is probed whole, pictures included, though only its sound is wanted.
  if (probe.isOverPixelLimit) throw new Error(job.pixelRefusal)
  if (probe.exitCode !== 0) throw unreadableError(job, probe.diagnostic)
  return parseAudioProbe(probe.text, job.displayPath)
}

/**
 * Make the file a stretch of sound is kept in while it is transcribed.
 * @param job - the call the sound is kept for; a host that refuses the file is reported under its tool's name.
 * @param seconds - the most the stretch may last.
 * @returns the file, empty; whoever makes it removes it.
 */
export function openSpeechScratch(job: MediaJob, seconds: number): Promise<SpeechScratch> {
  return SpeechScratch.open(seconds + CLOSING_SILENCE_SECONDS + SCRATCH_MARGIN_SECONDS, toolName(job.medium))
}

/**
 * Have ffmpeg decode a stretch of the first audio stream as 16 kHz mono
 * samples, the form the recognizer takes, with the silence that closes it, and
 * keep it in the scratch file.
 * @param job - the programs, guards and refusal wording of this call.
 * @param scratch - the file to keep the stretch in, made for it.
 * @param startSeconds - where the stretch starts, in seconds from the start of the recording.
 * @param seconds - the most the stretch may last.
 * @returns how many seconds of the recording were kept; zero when it holds no sound from there on.
 */
export async function extractSpeech(job: MediaJob, scratch: SpeechScratch, startSeconds: number, seconds: number): Promise<number> {
  const extraction = await runMediaProgram(job, job.ffmpeg, [
    '-nostdin', ...job.guards,
    '-ss', startSeconds.toFixed(3), '-t', Math.max(seconds, SHORTEST_STRETCH_SECONDS).toFixed(3), '-i', job.input,
    '-map', '0:a:0', '-vn', '-sn', '-dn',
    // Sound that starts late or has holes is filled with silence, so that a second of the file stays that second
    // of the transcript.
    '-af', `aresample=async=1:first_pts=0,apad=pad_dur=${CLOSING_SILENCE_SECONDS}`,
    '-ac', '1', '-ar', String(SPEECH_SAMPLE_RATE), '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
  ], { sink: scratch.take })
  if (scratch.failure !== undefined) throw scratch.failure
  // The scratch file takes what was asked for and a little more. Past that, ffmpeg did not stop where it was told.
  if (extraction.isCutShort) throw new Error(`${job.refusal}: more sound came out of it than the ${formatSeconds(seconds)} asked for`)
  if (extraction.isOverPixelLimit) throw new Error(job.pixelRefusal)
  if (extraction.exitCode !== 0) {
    throw new Error(`${job.refusal}: its sound could not be decoded${extraction.diagnostic === '' ? '' : ` (${extraction.diagnostic})`}`)
  }
  return Math.max(0, await scratch.finish() - CLOSING_SILENCE_SECONDS)
}

/**
 * Have the recognizer write down what is said in the scratch file.
 * @param job - the execution context and refusal wording of this call.
 * @param recognizer - the program and its arguments.
 * @param scratch - the file holding the stretch to transcribe, complete.
 * @param offsetSeconds - where that stretch starts in the recording.
 * @returns the stretches of speech found, on the recording's clock; empty when it holds none.
 */
export async function transcribeSpeech(
  job: MediaJob, recognizer: Recognizer, scratch: SpeechScratch, offsetSeconds: number,
): Promise<TranscriptSegment[]> {
  const chunks: Uint8Array[] = []
  let size = 0
  const heard = await runMediaProgram(job, recognizer.program, [...recognizer.args, scratch.path], {
    sink: (chunk) => {
      size += chunk.byteLength
      if (size > TRANSCRIPT_MAX_BYTES) return false
      chunks.push(chunk)
      return true
    },
  })
  if (heard.isCutShort) {
    throw new Error(`${job.refusal}: its transcript is larger than the ${TRANSCRIPT_MAX_BYTES} bytes ${toolName(job.medium)} reads in one call`)
  }
  if (heard.exitCode !== 0) {
    // The recognizer prints how it was set up before anything else; what went wrong is the last thing it says.
    throw new Error(`${job.refusal}: the speech recognizer failed${heard.closing === '' ? '' : ` (${heard.closing})`}`)
  }
  return parseTranscript(Buffer.concat(chunks).toString('utf8'), offsetSeconds)
}
