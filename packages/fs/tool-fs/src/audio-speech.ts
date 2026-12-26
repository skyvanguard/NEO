/**
 * The transcription of one stretch of a file, which `read_audio` returns and
 * `read_video` lists with its frames: the stretch one call covers, the turns
 * its programs wait for, the time a call is given for it, and the lines both
 * envelopes word alike. `audio-programs.ts` asks the programs for what a
 * transcription needs, `audio-scratch.ts` keeps the sound between them, and
 * `audio-transcript.ts` reads what they print.
 * @module @neo/tool-fs/src/audio-speech
 */

import { extractSpeech, openSpeechScratch, probeAudio, transcribeSpeech } from './audio-programs.ts'
import type { Recognizer, Transcriber } from './audio-programs.ts'
import type { SpeechScratch } from './audio-scratch.ts'
import { coveredStretch, resumePoint, withinStretch } from './audio-transcript.ts'
import type { AudioFacts, TranscriptSegment } from './audio-transcript.ts'
import { statedLength, takeMediaTurn, takeSpeechTurn } from './media-programs.ts'
import type { MediaJob, TimedJob } from './media-programs.ts'
import { formatSeconds } from './video-frames.ts'

/**
 * Parsers that work the length out from the bit rate when the file has no
 * header that states it: an MP3 of varying bit rate without one said 227
 * seconds and ran 300. What these state is shown as approximate and decides
 * nothing; for them the end of a recording is where its sound runs out.
 */
const ESTIMATING_DEMUXERS: ReadonlySet<string> = new Set(['mp3', 'aac'])

/**
 * Cooperative tool-call budget (ms) per second of sound one call may
 * transcribe: half a second, and never under five minutes in all. Ten minutes
 * of sound took 50 seconds to transcribe on eight threads of the reference
 * host and 69 on four; the rest is for the wait behind another transcription.
 */
const SPEECH_TIMEOUT_MS_PER_SECOND = 500

/** The least the cooperative budget of a transcription is (ms). */
export const SPEECH_MIN_TIMEOUT_MS = 300_000

/** Speech recognition as the deployment fixed it for the tools that transcribe. */
export interface SpeechOptions {
  transcriber: Transcriber
  /** Most seconds of sound one call transcribes. */
  maxSeconds: number
}

/** The stretch a call asks to have transcribed. */
export interface SpeechRequest {
  /** Where it starts, in seconds from the start of the recording. */
  start: number
  /** Where it ends; undefined for as far as the recording goes. */
  end: number | undefined
}

/** A stretch of a recording, in seconds from its start. */
export interface Stretch {
  startSeconds: number
  endSeconds: number
}

/** What is said in a stretch of a recording. */
export interface Transcript {
  /** The stretch of the recording the transcript covers. */
  range: Stretch
  /** The stretches of speech found in it, in order; empty when it holds none. */
  segments: TranscriptSegment[]
  /**
   * From where on, in seconds, the file gave no sound for the rest of the stretch:
   * its sound track holds none there, or the file is cut short. Absent when sound came for all of it.
   */
  noSoundFrom?: number
}

/** What a transcription gives: the facts of the sound, and what is said in the stretch covered. */
export interface SpeechRead extends Transcript {
  audio: AudioFacts
  /** Where to start the next call from; set when the recording goes on past the stretch covered. */
  nextStart?: number
}

/** How a transcript is declared in the output schema of a tool that returns one: the fields of {@link Transcript}. */
export const TRANSCRIPT_SCHEMA = {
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
} as const

/**
 * What stopped a transcription: the step it was at (`sound` for getting the
 * sound out of the file, `recognizer` for writing it down), the time it was
 * given (`time`), or the file itself (`no-sound`), which gave no sound from
 * the start of the stretch on and states no length that says the recording
 * runs past it. That last one is a fact about the file and not a failure of
 * a step.
 */
export type SpeechStop = 'sound' | 'recognizer' | 'time' | 'no-sound'

/** How a transcription went: what it gave, or what stopped it and the error it stopped with. */
export type SpeechAttempt = { read: SpeechRead } | { stoppedBy: SpeechStop; error: unknown }

/**
 * The cooperative tool-call budget of a transcription.
 * @param maxSeconds - the most seconds of sound one call transcribes.
 * @returns the budget in milliseconds.
 */
export function speechTimeoutMs(maxSeconds: number): number {
  return Math.max(SPEECH_MIN_TIMEOUT_MS, maxSeconds * SPEECH_TIMEOUT_MS_PER_SECOND)
}

/**
 * The second a line of a transcript is listed at: the one its stretch of speech starts at, to a tenth.
 * @param segment - the stretch of speech.
 * @returns the second shown.
 */
export function shownSecond(segment: TranscriptSegment): number {
  return Number(segment.startSeconds.toFixed(1))
}

/**
 * One stretch of speech as an envelope lists it.
 * @param segment - the stretch of speech.
 * @returns the line: the second it starts at, in brackets, and what is said.
 */
export function transcriptLine(segment: TranscriptSegment): string {
  return `[${shownSecond(segment)}] ${segment.text}`
}

/**
 * The line of an envelope for a stretch nothing is said in.
 * @param range - the stretch.
 * @returns the line.
 */
export function noSpeechLine(range: Stretch): string {
  return `No speech was found from ${formatSeconds(range.startSeconds)} to ${formatSeconds(range.endSeconds)}.`
}

/**
 * The line that says the file gave no sound for the end of the stretch.
 * @param said - what a transcription found.
 * @returns the line, led by a line feed; empty when sound came for all of the stretch.
 */
export function noSoundLine(said: Transcript): string {
  const { noSoundFrom, range } = said
  if (noSoundFrom === undefined) return ''
  const stretch = `${formatSeconds(noSoundFrom)} to ${formatSeconds(range.endSeconds)}`
  return `\nThe file gave no sound from ${stretch}: its sound track has none there, or the file is cut short.`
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
 * How far past its start a call wants to go.
 * @param request - the stretch asked for.
 * @returns the seconds to its `end`; infinite when it is to go as far as the recording turns out to.
 */
function askedSeconds(request: SpeechRequest): number {
  return (request.end ?? Number.POSITIVE_INFINITY) - request.start
}

/**
 * Probe the file and keep the stretch to transcribe in the scratch file.
 * @param job - the programs, guards and refusal wording of this call.
 * @param scratch - the file to keep the stretch in.
 * @param request - the stretch asked for.
 * @param stretchSeconds - the most the stretch may last.
 * @returns the facts of the sound and how many seconds of the recording were kept.
 */
async function hearStretch(
  job: MediaJob, scratch: SpeechScratch, request: SpeechRequest, stretchSeconds: number,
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
 * Everything a transcription does with the programs, over a scratch file made
 * for it: probe the file, keep the stretch in the scratch file, and have the
 * recognizer write down what is said in it.
 * @param job - the programs, guards and refusal wording to work under.
 * @param recognizer - the recognizer and its arguments.
 * @param request - the stretch asked for.
 * @param maxSeconds - the most seconds of sound one call transcribes.
 * @param scratch - the file to keep the stretch in.
 * @param reached - called with what would stop the transcription from there on: `no-sound` ahead of the refusal of
 *   a file that gave none, `recognizer` once the sound is kept and before the recognizer is given its turn.
 * @returns the facts of the sound, the stretch covered and what is said in it.
 */
async function transcribeStretch(
  job: MediaJob, recognizer: Recognizer, request: SpeechRequest, maxSeconds: number, scratch: SpeechScratch,
  reached: (stop: SpeechStop) => void,
): Promise<SpeechRead> {
  const { signal } = job.exec
  const asked = askedSeconds(request)
  const stretchSeconds = Math.min(asked, maxSeconds)
  // ffprobe and ffmpeg wait their turn with the reads of videos; they are done in a second or two.
  const { audio, heardSeconds } = await takeMediaTurn(job.medium, signal, () => hearStretch(job, scratch, request, stretchSeconds))
  const statedSeconds = audio.isDurationEstimate === true ? undefined : audio.durationSeconds
  const covered = coveredStretch({ startSeconds: request.start, askedSeconds: asked, maxSeconds, heardSeconds, statedSeconds })
  if (covered === undefined) {
    reached('no-sound')
    throw new Error(`${job.refusal}: ${noSoundReason(request.start, statedSeconds)}`)
  }
  const { endSeconds, noSoundFromSeconds } = covered
  reached('recognizer')
  // One transcription at a time in the whole process: it takes every thread it is given, for as long as a minute.
  // A stretch no sound came out of is not worth the wait.
  const said = heardSeconds > 0
    ? await takeSpeechTurn(job.medium, signal, () => transcribeSpeech(job, recognizer, scratch, request.start))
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
}

/**
 * Transcribe a stretch of the file, and say what stopped the transcription
 * when one thing did, instead of throwing it: the sound could not be got out
 * of the file, the file gave none, the recognizer did not write it down, or
 * the time given ran out. A cancelled call is not an outcome of its
 * transcription, and throws. The scratch file the sound is kept in is removed
 * whatever comes of it.
 * @param job - the programs, guards and refusal wording of this call.
 * @param recognizer - the recognizer and its arguments.
 * @param request - the stretch asked for.
 * @param maxSeconds - the most seconds of sound one call transcribes.
 * @param timed - the time the transcription has, as `withDeadline` gave it to `job`: its waits are given up and its
 *   programs stopped when that runs out. Whoever made it releases it. Without one, only the end of the call stops
 *   the transcription.
 * @returns what the transcription gave, or what stopped it.
 */
export async function attemptSpeech(
  job: MediaJob, recognizer: Recognizer, request: SpeechRequest, maxSeconds: number, timed?: TimedJob,
): Promise<SpeechAttempt> {
  let step: SpeechStop = 'sound'
  const whatStopped = (): SpeechStop => (timed?.isOver() === true ? 'time' : step)
  let stoppedBy: SpeechStop | undefined
  try {
    const scratch = await openSpeechScratch(job, Math.min(askedSeconds(request), maxSeconds))
    try {
      return { read: await transcribeStretch(timed?.job ?? job, recognizer, request, maxSeconds, scratch, (stop) => { step = stop }) }
    } catch (error: unknown) {
      // Asked as the transcription stops: time that runs out while the scratch file is removed stopped nothing.
      stoppedBy = whatStopped()
      throw error
    } finally {
      await scratch.remove()
    }
  } catch (error: unknown) {
    // The call's own signal: the one of a timed job also aborts when its time runs out.
    if (job.exec.signal.aborted) throw error
    return { stoppedBy: stoppedBy ?? whatStopped(), error }
  }
}

/**
 * Transcribe a stretch of the file.
 * @param job - the programs, guards and refusal wording of this call.
 * @param recognizer - the recognizer and its arguments.
 * @param request - the stretch asked for.
 * @param maxSeconds - the most seconds of sound one call transcribes.
 * @returns the facts of the sound, the stretch covered and what is said in it.
 */
export async function readSpeech(job: MediaJob, recognizer: Recognizer, request: SpeechRequest, maxSeconds: number): Promise<SpeechRead> {
  const attempt = await attemptSpeech(job, recognizer, request, maxSeconds)
  if ('error' in attempt) throw attempt.error
  return attempt.read
}
