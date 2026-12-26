/**
 * What `read_video` does about the sound of the range it samples: once the
 * frames are stored it has that range transcribed, as `read_audio` would, and
 * lists what is said with the frames in one list by time, so that the model
 * does not have to call two tools and match their clocks.
 *
 * The frames never wait on the outcome. A transcription that comes to nothing
 * leaves the read its frames, a line that says why and a field that names the
 * reason; only a cancelled call takes the frames with it. A range the file
 * holds no sound for is not such a failure: it is a transcript without speech
 * that says from where on there was no sound.
 * @module @neo/tool-fs/src/video-speech
 */

import { findRecognizer } from './audio-programs.ts'
import type { Recognizer } from './audio-programs.ts'
import { attemptSpeech, noSoundLine, noSpeechLine, shownSecond, transcriptLine } from './audio-speech.ts'
import type { SpeechOptions, SpeechStop, Stretch, Transcript } from './audio-speech.ts'
import { roundSeconds } from './audio-transcript.ts'
import { quotable, withDeadline } from './media-programs.ts'
import type { MediaJob, TimedJob } from './media-programs.ts'
import { formatSeconds } from './video-frames.ts'
import type { VideoFacts } from './video-frames.ts'

/**
 * Why a read that was to say what is said in its range does not:
 * - `range-too-long`: the range is longer than one call transcribes;
 * - `no-audio-track`: the video has no sound;
 * - `recognizer-missing`: the speech recognizer was not found on the host;
 * - `sound-unreadable`: the sound could not be got out of the file;
 * - `recognizer-failed`: the recognizer did not write down what it was given;
 * - `out-of-time`: the time the call had for it ran out first.
 */
export const TRANSCRIPT_GAP_REASONS = [
  'range-too-long', 'no-audio-track', 'recognizer-missing', 'sound-unreadable', 'recognizer-failed', 'out-of-time',
] as const

/** One of the reasons a range was not transcribed. */
export type TranscriptGapReason = typeof TRANSCRIPT_GAP_REASONS[number]

/** Longest explanation of a transcription that came to nothing: the words of a refusal and one quoted program line. */
const GAP_DETAIL_MAX_CHARS = 300

/** What a program is to tell of a range that was to be transcribed and was not. */
export interface TranscriptGap {
  reason: TranscriptGapReason
  /** The same in words, on one line; for a transcription that failed, with what the program that failed said. */
  detail: string
  /** The most seconds one call transcribes; set with `range-too-long`. */
  maxSeconds?: number
}

/**
 * What a read has to tell about the sound of its range. At most one of the
 * two is set, and neither when the call asked for no transcript, the
 * deployment has no recognizer, or the range is a single instant.
 */
export interface VideoSaid {
  /** What is said in the range, on the clock of the frames. */
  transcript?: Transcript
  /** Why the range was not transcribed. */
  untranscribed?: TranscriptGap
}

/** One line of a list by time. */
export interface TimedLine {
  /** The second the line is listed at. */
  atSeconds: number
  line: string
}

/** How the envelope tells of the images of a read. */
export interface ImageListing {
  /** The line that announces the images and opens the list, colon included. */
  following: string
  /** The lines of the list, in the order of the video. */
  lines: string[]
}

/** The reason each stop of a transcription that failed is told as. */
const STOP_REASONS: Readonly<Record<Exclude<SpeechStop, 'no-sound'>, TranscriptGapReason>> = {
  sound: 'sound-unreadable',
  recognizer: 'recognizer-failed',
  time: 'out-of-time',
}

/** What the model can do about a range that was not transcribed for want of room in one call. */
const WAYS_OUT = ' Narrow the range, or call read_audio for the sound alone.'

/**
 * Tell of a transcription that failed: in the log, and as the gap the read reports.
 * @param job - the refusal wording and the logger of this call.
 * @param reason - which of the reasons it was.
 * @param error - what the step that failed threw.
 * @returns the gap.
 */
function failed(job: MediaJob, reason: TranscriptGapReason, error: unknown): VideoSaid {
  const message = error instanceof Error ? error.message : String(error)
  // A refusal opens with the file and what it was read as: the line it goes in is already about that file.
  const opening = `${job.refusal}: `
  const detail = reason === 'out-of-time'
    ? 'the time this call had ran out first'
    : quotable(message.startsWith(opening) ? message.slice(opening.length) : message, GAP_DETAIL_MAX_CHARS)
  // The error goes to the log whole. Its cause is what the host said when a program could not be started or the
  // scratch file not kept, and the model is told none of that.
  job.ctx.logger.warn('read_video: what is said in "%s" was not transcribed (%s): %s: %o', job.displayPath, reason, detail, error)
  return { untranscribed: { reason, detail } }
}

/**
 * Find the recognizer and have it write down what is said in a range, within the time given for both.
 * @param job - the job of the call, whose own cancellation ends the read.
 * @param timed - the same job with the time the sound has.
 * @param speech - speech recognition as the deployment fixed it.
 * @param range - the range to transcribe, already checked against what one call transcribes.
 * @returns what is said in the range, or why that is not known.
 */
async function transcribeInTime(job: MediaJob, timed: TimedJob, speech: SpeechOptions, range: Stretch): Promise<VideoSaid> {
  const { startSeconds, endSeconds } = range
  let recognizer: Recognizer
  try {
    recognizer = await findRecognizer(timed.job, speech.transcriber)
  } catch (error: unknown) {
    // The call's own signal: the one of the timed job also aborts when its time runs out.
    if (job.exec.signal.aborted) throw error
    return failed(job, timed.isOver() ? 'out-of-time' : 'recognizer-missing', error)
  }
  // The range is the bound: it was checked against the deployment's, and none of it is left for a later call.
  const attempt = await attemptSpeech(job, recognizer, { start: startSeconds, end: endSeconds }, endSeconds - startSeconds, timed)
  if (!('error' in attempt)) {
    const { segments, noSoundFrom } = attempt.read
    return { transcript: { range: attempt.read.range, segments, ...noSoundFrom === undefined ? {} : { noSoundFrom } } }
  }
  // A file that holds no sound from the start of the range on is told as that, like one whose sound ends within the
  // range: it is what the file holds, and nothing failed. The seconds are rounded as those of every transcript are.
  if (attempt.stoppedBy === 'no-sound') {
    const stretch = { startSeconds, endSeconds: roundSeconds(endSeconds) }
    return { transcript: { range: stretch, segments: [], noSoundFrom: roundSeconds(startSeconds) } }
  }
  return failed(job, STOP_REASONS[attempt.stoppedBy], attempt.error)
}

/**
 * Have the range a read samples transcribed. Nothing here fails the read: a
 * range that is not transcribed is told with its reason, and a transcription
 * that failed is logged as well. A cancelled call throws. Everything done for
 * the sound, from the search for the recognizer on, ends by `deadlineAt`:
 * what is still waiting or running then is given up, and the read is told
 * that the time ran out.
 * @param job - the programs, guards and refusal wording of this call.
 * @param speech - speech recognition as the deployment fixed it.
 * @param video - the probed facts of the video.
 * @param range - the range the read sampled.
 * @param deadlineAt - the instant, on the clock of `performance.now()`, by which the transcription has to be done.
 * @returns what is said in the range, or why that is not known; neither for a range of a single instant.
 */
export async function transcribeRange(
  job: MediaJob, speech: SpeechOptions, video: VideoFacts, range: Stretch, deadlineAt: number,
): Promise<VideoSaid> {
  const { startSeconds, endSeconds } = range
  // To the millisecond, the finest the programs take: a single instant holds no sound to write down.
  if (roundSeconds(endSeconds) <= roundSeconds(startSeconds)) return {}
  if (!video.hasAudio) return { untranscribed: { reason: 'no-audio-track', detail: 'the video has no audio track' } }
  // Whole seconds: a video said to run ten minutes usually runs a few frames more.
  if (Math.floor(endSeconds - startSeconds) > speech.maxSeconds) {
    const detail = `the range is longer than the ${formatSeconds(speech.maxSeconds)} one call transcribes`
    return { untranscribed: { reason: 'range-too-long', detail, maxSeconds: speech.maxSeconds } }
  }
  const timed = withDeadline(job, deadlineAt)
  try {
    return await transcribeInTime(job, timed, speech, range)
  } finally {
    timed.release()
  }
}

/**
 * The lines of the envelope about the sound of the range, ahead of the list:
 * why it was not transcribed, or that nothing is said in it, and from where on
 * the file gave no sound.
 * @param said - what the read has to tell about the sound.
 * @returns the lines, each led by a line feed; empty when there is nothing to tell ahead of the list.
 */
export function soundLines(said: VideoSaid): string {
  const { transcript, untranscribed } = said
  if (transcript !== undefined) return `${transcript.segments.length === 0 ? `\n${noSpeechLine(transcript.range)}` : ''}${noSoundLine(transcript)}`
  // The facts of the video already say that it has no audio track.
  if (untranscribed === undefined || untranscribed.reason === 'no-audio-track') return ''
  const waysOut = untranscribed.reason === 'range-too-long' || untranscribed.reason === 'out-of-time' ? WAYS_OUT : ''
  return `\nWhat is said was not transcribed: ${untranscribed.detail}.${waysOut}`
}

/**
 * How the line that announces the images ends: with the list of their times
 * alone, or with a list that holds what is said as well.
 * @param shown - how the images are told of in a list with speech, as in `the frames, numbered`.
 * @param transcript - what is said in the range, when it was transcribed.
 * @returns the end of the announcement, colon included.
 */
export function listOpening(shown: string, transcript: Transcript | undefined): string {
  if (transcript === undefined || transcript.segments.length === 0) return ':'
  const stretch = `${formatSeconds(transcript.range.startSeconds)} to ${formatSeconds(transcript.range.endSeconds)}`
  return `. Below, by time: ${shown}, and what is said from ${stretch}, each line in brackets at the second it starts:`
}

/**
 * Put the images of a read and what is said in its range in one list by time.
 * A line of speech is placed by the second it is listed at; an image and a
 * line at the same second go image first.
 * @param images - one line per image, in ascending order of time.
 * @param transcript - what is said in the range, when it was transcribed.
 * @returns the lines of the list, in the order of the video.
 */
export function timeline(images: readonly TimedLine[], transcript: Transcript | undefined): string[] {
  const spoken = (transcript?.segments ?? []).map(segment => ({ atSeconds: shownSecond(segment), line: transcriptLine(segment), rank: 1 }))
  return [...images.map(image => ({ ...image, rank: 0 })), ...spoken]
    .toSorted((one, other) => one.atSeconds - other.atSeconds || one.rank - other.rank)
    .map(entry => entry.line)
}
