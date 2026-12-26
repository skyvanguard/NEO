/**
 * What `read_video` works out from ffprobe's output without touching the file:
 * the facts a probe states, the instants a read samples, and which frame is on
 * screen at each of them. Everything here is a pure function over text that
 * describes an untrusted file; `video-programs.ts` runs the programs.
 *
 * A frame is chosen by its own timestamp, not by seeking to the sampled
 * instant: ffmpeg's seek returns the first frame at or after an instant, which
 * on a recording that only stores a frame when the picture changes is a later
 * picture, or none at all past the last change.
 * @module @neo/tool-fs/src/video-frames
 */

import type { PictureSize } from './time-label.ts'

/** Longest line of the timestamp listing that is read; a real one is under 40 characters. */
const TIMESTAMP_LINE_MAX_CHARS = 64

/** What the probe establishes about a video before any frame is decoded. */
export interface VideoFacts {
  durationSeconds: number
  /** Width as displayed, after the rotation the file asks for. */
  width: number
  /** Height as displayed, after the rotation the file asks for. */
  height: number
  frameRate?: number
  codec: string
  hasAudio: boolean
}

/** The probe's answer: what the first video stream is, how long the file says it runs, and where its clock starts. */
export interface VideoProbe {
  stream: Omit<VideoFacts, 'durationSeconds'>
  /**
   * The size of the picture in square pixels, a rotation applied, when the file states pixels that are not square:
   * what a player shows of a picture stored as 1440x1080 with pixels 4 wide to 3 tall is 1920x1080. Absent for
   * square pixels, where it is the size of the stream.
   */
  displaySize?: PictureSize
  /** The duration the container states, or else the stream, in seconds; absent when neither states one. */
  statedSeconds?: number
  /** The container's first timestamp in seconds; frame timestamps and seeks count from it. */
  startSeconds: number
}

/** When one returned frame was on screen, among the sampled instants. */
export interface FrameSpan {
  /** The first sampled instant the frame was on screen at, in seconds from the start of the video. */
  atSeconds: number
  /** The last sampled instant it was still on screen at; absent when it was on screen at one only. */
  untilSeconds?: number
}

/**
 * What is known about a file whose frames were listed with a complaint, as
 * those of a file cut short are: it still states its whole length, and its
 * last readable frame then answers for every instant after it.
 */
export interface ReadCaution {
  /** One line of what the host's media reader wrote while listing the frames. */
  complaint: string
  /** The timestamp of the last frame it listed, in seconds from the start of the video. */
  lastFrameSeconds: number
}

/** One distinct frame chosen for the sampled instants it was on screen at. */
export interface FrameSample extends FrameSpan {
  /** The frame's own timestamp, in seconds from the start of the video. */
  frameSeconds: number
}

/** Finds the frame on screen at each sampled instant; built by {@link createFrameIndex}. */
export interface FrameIndex {
  /** Note one frame's timestamp, in seconds from the start of the video. */
  add: (frameSeconds: number) => void
  /** The distinct frames on screen at the sampled instants, in ascending order; empty when no frame was noted. */
  samples: () => FrameSample[]
}

/** Reads a program's stdout line by line as it arrives; built by {@link createLineReader}. */
export interface LineReader {
  /** Take the next piece of the program's stdout. */
  push: (chunk: Uint8Array) => void
  /** Read whatever the last piece left unfinished. */
  end: () => void
}

/**
 * The digits seconds are written with wherever the model reads them:
 * milliseconds at most, no trailing zeros.
 * @param value - a time or a length in seconds, zero or more.
 * @returns the number as text, such as `31.25`.
 */
export function secondsText(value: number): string {
  return String(Number(value.toFixed(3)))
}

/**
 * Render seconds for the model, with their unit.
 * @param value - a time or a length in seconds.
 * @returns the value with its unit, such as `31.25 s`.
 */
export function formatSeconds(value: number): string {
  return `${secondsText(value)} s`
}

/**
 * The instants a sampled frame answers for, without the timestamp it is decoded by.
 * @param sample - the frame chosen for those instants.
 * @returns when it was on screen.
 */
export function frameSpan(sample: FrameSample): FrameSpan {
  return { atSeconds: sample.atSeconds, ...sample.untilSeconds === undefined ? {} : { untilSeconds: sample.untilSeconds } }
}

/**
 * Render when a returned frame was on screen, among the sampled instants.
 * @param span - the instants the frame answers for.
 * @returns the instant, such as `31.25 s`, or `31.25 s to 53.75 s (unchanged)` for a frame on screen at several in a row.
 */
export function spanText(span: FrameSpan): string {
  return `${formatSeconds(span.atSeconds)}${span.untilSeconds === undefined ? '' : ` to ${formatSeconds(span.untilSeconds)} (unchanged)`}`
}

/**
 * The instants to sample: the midpoints of equal slices of the range, so the
 * first and last frames are never a fade or a black lead-in. A range with no
 * length yields the single instant it names.
 * @param start - range start in seconds.
 * @param end - range end in seconds, at or after `start`.
 * @param count - how many frames were asked for.
 * @returns the distinct instants in ascending order, rounded to milliseconds.
 */
export function frameTimes(start: number, end: number, count: number): number[] {
  const span = end - start
  const times = Array.from({ length: span === 0 ? 1 : count }, (_, index) =>
    Math.round((start + (index + 0.5) * span / count) * 1000) / 1000)
  return [...new Set(times)]
}

/**
 * Find, in one pass over a video's frame timestamps in any order, the frame on
 * screen at each sampled instant: the last one at or before it. Only one
 * timestamp per instant is kept, so memory does not grow with the video.
 * @param instants - the sampled instants in ascending order, in seconds from the start of the video.
 * @returns the index: feed it every frame timestamp, then read its samples.
 */
export function createFrameIndex(instants: readonly number[]): FrameIndex {
  const onScreen: (number | undefined)[] = instants.map(() => undefined)
  let earliest: number | undefined
  return {
    add(frameSeconds: number): void {
      if (earliest === undefined || frameSeconds < earliest) earliest = frameSeconds
      for (const [index, instant] of instants.entries()) {
        const held = onScreen[index]
        if (frameSeconds <= instant && (held === undefined || frameSeconds > held)) onScreen[index] = frameSeconds
      }
    },
    samples(): FrameSample[] {
      const first = earliest
      if (first === undefined) return []
      return instants.reduce<FrameSample[]>((samples, instant, index) => {
        // An instant ahead of the first frame shows that frame: nothing earlier exists.
        const frameSeconds = onScreen[index] ?? first
        const last = samples.at(-1)
        // Frames come in order, so one frame on screen at two instants was on screen all the way between them.
        return last?.frameSeconds === frameSeconds
          ? [...samples.slice(0, -1), { ...last, untilSeconds: instant }]
          : [...samples, { atSeconds: instant, frameSeconds }]
      }, [])
    },
  }
}

/**
 * Hand over the lines of a program's stdout as its chunks arrive. A line
 * longer than `maxChars` is skipped, and no more than that is ever held, so
 * output without a line break in it does not pile up.
 * @param maxChars - the longest line handed over.
 * @param onLine - receives each line, without its line feed.
 * @returns the reader: push each stdout chunk, then end it once the program is done.
 */
export function createLineReader(maxChars: number, onLine: (line: string) => void): LineReader {
  let pending = ''
  const readLine = (line: string): void => {
    if (line.length <= maxChars) onLine(line)
  }
  return {
    push(chunk: Uint8Array): void {
      const lines = (pending + Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString('latin1')).split('\n')
      // One character past the limit already marks the unfinished line as one to skip.
      pending = (lines.pop() as string).slice(0, maxChars + 1)
      for (const line of lines) readLine(line)
    },
    end(): void {
      readLine(pending)
      pending = ''
    },
  }
}

/**
 * Read frame timestamps out of ffprobe's `packet=pts_time,dts_time` CSV as it
 * arrives. A frame without a presentation time counts by its decode time; a
 * line with neither is skipped.
 * @param startSeconds - the container's first timestamp, subtracted from every frame's.
 * @param onFrame - receives each frame timestamp, in seconds from the start of the video.
 * @returns the reader: push each stdout chunk, then end it once the program is done.
 */
export function createTimestampReader(startSeconds: number, onFrame: (frameSeconds: number) => void): LineReader {
  return createLineReader(TIMESTAMP_LINE_MAX_CHARS, (line) => {
    const [presented, decoded] = line.split(',')
    const presentedAt = Number.parseFloat(presented as string)
    const at = Number.isFinite(presentedAt) ? presentedAt : Number.parseFloat(decoded ?? '')
    // Microseconds are what ffprobe prints; rounding keeps the subtraction from inventing digits.
    if (Number.isFinite(at)) onFrame(Math.round((at - startSeconds) * 1e6) / 1e6)
  })
}

/**
 * True for a JSON object, the only shape a probe entry is read from.
 * @param value - a value parsed from a probe's JSON.
 * @returns whether it is an object with fields to read.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * A positive finite number parsed from a probe field.
 * @param value - the field, a number or its text.
 * @returns the number, or undefined when the field holds none above zero.
 */
export function positiveNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number.parseFloat(value) : value
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

/**
 * The most a pixel is taken to be wider than it is tall, or taller than it is wide. The shapes video is made with stay
 * under three to one; one past this bound is a mistake of the file, and following it would leave a strip of a picture.
 */
const PIXEL_SHAPE_LIMIT = 10

/**
 * The width a picture is shown at, from the shape ffprobe states for its pixels as `wide:tall`.
 * @param value - the `sample_aspect_ratio` of the stream.
 * @param width - the width the picture is stored at, in pixels.
 * @returns the width in square pixels, 1 at the least; undefined when the file states no shape, a square one, or one
 * past `PIXEL_SHAPE_LIMIT` either way.
 */
function shownWidth(value: unknown, width: number): number | undefined {
  if (typeof value !== 'string') return undefined
  const [wide, tall] = value.split(':').map(Number)
  // ffprobe writes 0:1 for a shape the file does not state.
  if (wide === undefined || tall === undefined || !(wide > 0) || !(tall > 0) || wide === tall) return undefined
  const shape = wide / tall
  if (shape > PIXEL_SHAPE_LIMIT || shape < 1 / PIXEL_SHAPE_LIMIT) return undefined
  return Math.max(1, Math.round(width * shape))
}

/** A frame rate from ffprobe's `num/den` form, to two decimals, or undefined when it names none that large. */
function frameRateOf(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined
  const [numerator, denominator] = value.split('/')
  const rate = Math.round(Number(numerator) / Number(denominator ?? '1') * 100) / 100
  return Number.isFinite(rate) && rate > 0 ? rate : undefined
}

/**
 * Read the probe's JSON as facts about the video. The JSON describes an
 * untrusted file, so every field is checked rather than assumed.
 * @param json - ffprobe's `-of json` output.
 * @param displayPath - the backend-resolved path rendered in refusals.
 * @returns the facts of the first video stream, the stated duration and the container's start time.
 */
export function parseVideoProbe(json: string, displayPath: string): VideoProbe {
  let probed: unknown
  try {
    probed = JSON.parse(json)
  } catch {
    probed = undefined
  }
  const root = isRecord(probed) ? probed : {}
  const streams = (Array.isArray(root['streams']) ? root['streams'] : []).filter(isRecord)
  const video = streams.find(stream => stream['codec_type'] === 'video')
  const width = positiveNumber(video?.['width'])
  const height = positiveNumber(video?.['height'])
  if (video === undefined || width === undefined || height === undefined) {
    throw new Error(`cannot read "${displayPath}" as a video: it has no video stream`)
  }
  const format = isRecord(root['format']) ? root['format'] : {}
  const statedSeconds = positiveNumber(format['duration']) ?? positiveNumber(video['duration'])
  const frameRate = frameRateOf(video['avg_frame_rate'])
  // A phone records sideways and asks for a quarter turn; ffmpeg applies it to every frame it writes.
  const sideData = (Array.isArray(video['side_data_list']) ? video['side_data_list'] : []).filter(isRecord)
  const isQuarterTurned = sideData.some(entry => typeof entry['rotation'] === 'number' && Math.abs(entry['rotation']) % 180 === 90)
  const startSeconds = typeof format['start_time'] === 'string' ? Number.parseFloat(format['start_time']) : Number.NaN
  // The shape of a pixel is stated for the picture as stored: turned, its widened side is the height.
  const shown = shownWidth(video['sample_aspect_ratio'], width)
  return {
    stream: {
      width: isQuarterTurned ? height : width,
      height: isQuarterTurned ? width : height,
      ...frameRate === undefined ? {} : { frameRate },
      codec: typeof video['codec_name'] === 'string' ? video['codec_name'] : 'unknown',
      hasAudio: streams.some(stream => stream['codec_type'] === 'audio'),
    },
    ...shown === undefined ? {} : { displaySize: isQuarterTurned ? { width: height, height: shown } : { width: shown, height } },
    ...statedSeconds === undefined ? {} : { statedSeconds },
    startSeconds: Number.isFinite(startSeconds) ? startSeconds : 0,
  }
}
