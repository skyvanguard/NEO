/**
 * What `read_audio` works out without touching the file: the facts a probe
 * states about the sound, the transcript the recognizer wrote, and the stretch
 * of the recording one call accounts for. Everything here is a pure function
 * over what the programs said about an untrusted file; `audio-programs.ts`
 * runs the programs.
 * @module @neo/tool-fs/src/audio-transcript
 */

import { isRecord, positiveNumber } from './video-frames.ts'

/** Longest line of the recognizer's output that is read; twenty seconds of speech are a few hundred characters. */
const TRANSCRIPT_LINE_MAX_CHARS = 4_000

/**
 * One line of the recognizer's output: when a stretch of speech starts and
 * ends, in seconds, and what was said, whatever characters that holds.
 */
const TRANSCRIPT_LINE = /^(\d+(?:\.\d+)?) -- (\d+(?:\.\d+)?): (.*)$/s

/**
 * How near the end of a stretch (seconds) a line has to end for its speech to
 * count as still going where the stretch stops. The voice detector closes a
 * line half a second into a silence; speech cut off by the end of the stretch
 * runs right up to it.
 */
const OPEN_END_SECONDS = 0.5

/** Seconds two times may differ by and still count as the same: a container rounds what it states. */
const SAME_MOMENT_SECONDS = 0.05

/**
 * The least time without sound at the end of a stretch that is worth telling.
 * A video's pictures commonly outlast its sound by a frame or two, and a
 * container's length its samples by a packet; no sentence fits in under a second.
 */
const NO_SOUND_WORTH_TELLING_SECONDS = 1

/** What the probe establishes about the sound of a file before any of it is decoded. */
export interface AudioFacts {
  codec: string
  sampleRate?: number
  channels?: number
  /** How long the recording runs, in seconds; absent when the file does not state it. */
  durationSeconds?: number
  /** True when that length may have been worked out from the bit rate, and so can be far from the real one. */
  isDurationEstimate?: boolean
}

/** The probe's answer: what the first audio stream is, how long the file says it runs, and where its clock starts. */
export interface AudioProbe {
  stream: Omit<AudioFacts, 'durationSeconds'>
  /** The duration the container states, or else the stream, in seconds; absent when neither states one. */
  statedSeconds?: number
  /** The container's first timestamp in seconds; seeks count from it. */
  startSeconds: number
}

/** One stretch of speech and what was said in it. */
export interface TranscriptSegment {
  /** When it starts, in seconds from the start of the recording. */
  startSeconds: number
  /** When it ends, in seconds from the start of the recording. */
  endSeconds: number
  text: string
}

/** What a call asked for, what came out of the file for it, and what the file says of itself. */
export interface Listening {
  /** Where the call starts, in seconds from the start of the recording. */
  startSeconds: number
  /** How far past its start the caller wants to go; infinite when to the end. */
  askedSeconds: number
  /** The most one call covers. */
  maxSeconds: number
  /** Seconds of sound that came out of the file for the stretch. */
  heardSeconds: number
  /** How long the file says it runs, when what it says can be relied on. */
  statedSeconds: number | undefined
}

/** The stretch of a recording one call accounts for. */
export interface CoveredStretch {
  /** Where it ends, in seconds from the start of the recording. */
  endSeconds: number
  /** True when the call stopped at its bound with more of the recording to come. */
  goesOn: boolean
  /**
   * From where on the file gave no sound for the rest of the stretch, when it
   * did so for a second or more: the track holds none there, or the file is cut short.
   */
  noSoundFromSeconds?: number
}

/**
 * Read the probe's JSON as facts about the sound. The JSON describes an
 * untrusted file, so every field is checked rather than assumed.
 * @param json - ffprobe's `-of json` output.
 * @param displayPath - the backend-resolved path rendered in refusals.
 * @returns the facts of the first audio stream, the stated duration and the container's start time.
 */
export function parseAudioProbe(json: string, displayPath: string): AudioProbe {
  let probed: unknown
  try {
    probed = JSON.parse(json)
  } catch {
    probed = undefined
  }
  const root = isRecord(probed) ? probed : {}
  const streams = (Array.isArray(root['streams']) ? root['streams'] : []).filter(isRecord)
  const audio = streams.find(stream => stream['codec_type'] === 'audio')
  if (audio === undefined) throw new Error(`cannot read "${displayPath}" as audio: it has no audio track`)
  const format = isRecord(root['format']) ? root['format'] : {}
  const statedSeconds = positiveNumber(format['duration']) ?? positiveNumber(audio['duration'])
  const sampleRate = positiveNumber(audio['sample_rate'])
  const channels = positiveNumber(audio['channels'])
  const startSeconds = typeof format['start_time'] === 'string' ? Number.parseFloat(format['start_time']) : Number.NaN
  return {
    stream: {
      codec: typeof audio['codec_name'] === 'string' ? audio['codec_name'] : 'unknown',
      ...sampleRate === undefined ? {} : { sampleRate },
      ...channels === undefined ? {} : { channels },
    },
    ...statedSeconds === undefined ? {} : { statedSeconds },
    startSeconds: Number.isFinite(startSeconds) ? startSeconds : 0,
  }
}

/**
 * Work out the stretch a call accounts for. What ends a recording is its sound
 * running out, so the stretch ends where the sound did, with one exception: a
 * track can start late or have a hole in it, and no sound comes out of the
 * file for that time. Where the file says the recording runs on past it, that
 * time is part of the stretch, and the stretch says from where on the file
 * gave no sound: a file cut short looks the same, and is not to be passed off
 * as silence. A length the file states is never taken as the end against
 * sound that went on past it.
 * @param listening - what the call asked for, what came out of the file, and what the file says.
 * @returns where the stretch ends and whether more follows; undefined when the file holds no sound from the start on.
 */
export function coveredStretch(listening: Listening): CoveredStretch | undefined {
  const { startSeconds, askedSeconds, maxSeconds, heardSeconds, statedSeconds } = listening
  const statedLeft = (statedSeconds ?? 0) - startSeconds
  const covered = Math.min(askedSeconds, maxSeconds, Math.max(heardSeconds, statedLeft))
  if (covered <= 0) return undefined
  const endSeconds = roundSeconds(startSeconds + covered)
  // More follows when the call stopped at its bound and not at the end of what was wanted,
  const stoppedAtBound = askedSeconds > maxSeconds + SAME_MOMENT_SECONDS && covered >= maxSeconds - SAME_MOMENT_SECONDS
  // unless the file says the recording ends right there.
  const endsThere = statedSeconds !== undefined && Math.abs(statedSeconds - endSeconds) <= SAME_MOMENT_SECONDS
  const isSoundMissing = covered - heardSeconds >= NO_SOUND_WORTH_TELLING_SECONDS
  return {
    endSeconds,
    goesOn: stoppedAtBound && !endsThere,
    ...isSoundMissing ? { noSoundFromSeconds: roundSeconds(startSeconds + heardSeconds) } : {},
  }
}

/**
 * Read the recognizer's output as a transcript. Each line it prints for a
 * stretch of speech carries when the stretch starts and ends, counted from the
 * start of the sound it was given.
 * @param output - what the recognizer printed.
 * @param offsetSeconds - where the sound it was given starts in the recording.
 * @returns the stretches of speech with something said in them, in the order printed, on the recording's clock.
 */
export function parseTranscript(output: string, offsetSeconds: number): TranscriptSegment[] {
  const segments: TranscriptSegment[] = []
  for (const line of output.split('\n')) {
    if (line.length > TRANSCRIPT_LINE_MAX_CHARS) continue
    const heard = TRANSCRIPT_LINE.exec(line.trimEnd())
    if (heard === null) continue
    // What was said reaches the model as text: control and format characters could redraw or reorder what surrounds it.
    const text = (heard[3] as string).replaceAll(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').trim()
    if (text === '') continue
    segments.push({
      startSeconds: roundSeconds(offsetSeconds + Number(heard[1])),
      endSeconds: roundSeconds(offsetSeconds + Number(heard[2])),
      text,
    })
  }
  return segments
}

/**
 * Keep a transcript within the stretch it was made from. The silence added
 * after the stretch lets the recognizer end a line past it, where nothing was
 * said.
 * @param segments - the stretches of speech found, on the recording's clock.
 * @param endSeconds - where the stretch ends.
 * @returns the lines that start before that end, none of them ending after it.
 */
export function withinStretch(segments: readonly TranscriptSegment[], endSeconds: number): TranscriptSegment[] {
  return segments
    .filter(segment => segment.startSeconds < endSeconds)
    .map(segment => ({ ...segment, endSeconds: Math.min(segment.endSeconds, endSeconds) }))
}

/**
 * Where the next call should start after one that stopped at its bound. A
 * sentence still being said where the stretch stops comes out cut in two, so
 * the next call starts at that sentence and hears it whole, unless that would
 * leave this call with less than half of its stretch.
 * @param segments - the lines of the stretch, in order, none ending after it.
 * @param startSeconds - where the stretch starts.
 * @param endSeconds - where the stretch ends.
 * @returns the start of the line left open at the end, or the end itself when no line is.
 */
export function resumePoint(segments: readonly TranscriptSegment[], startSeconds: number, endSeconds: number): number {
  const last = segments.at(-1)
  if (last === undefined || last.endSeconds < endSeconds - OPEN_END_SECONDS) return endSeconds
  return last.startSeconds - startSeconds >= (endSeconds - startSeconds) / 2 ? last.startSeconds : endSeconds
}

/**
 * Round a time to the millisecond, the finest the programs report.
 * @param seconds - a time in seconds.
 * @returns the same time without the noise a sum of fractions leaves.
 */
export function roundSeconds(seconds: number): number {
  return Math.round(seconds * 1000) / 1000
}
