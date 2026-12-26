/**
 * The model-facing `read_video` tool: samples frames from a video file with the
 * host's ffmpeg and returns them as image blocks, so a model that accepts image
 * input can watch a video. Frames share the lifecycle of `read_image` images:
 * each is durably committed through the attachment service before the result
 * is recorded.
 *
 * This module owns the tool: its arguments, the gates that run before any
 * process, and the envelope. `video-programs.ts` asks ffprobe and ffmpeg for
 * what a read needs, `media-programs.ts` runs and bounds them,
 * `video-shots.ts` places the instants of a read, `video-frames.ts` decides
 * which frame answers for an instant, and `time-label.ts` writes that instant
 * above the frame.
 *
 * Timestamps travel twice. One numbered list goes ahead of the images instead
 * of a label before each image: chat-completions routes deliver a tool
 * result's text first and its images together afterwards, so text between
 * the images would arrive as a list anyway. And each image carries its own
 * time in a band above the picture, so a frame is tied to its instant by more
 * than its place in the order.
 *
 * Where the deployment has a speech recognizer, `video-speech.ts` has the same
 * range transcribed once the frames are stored, and that list holds what is
 * said as well, each line at the second it starts.
 *
 * A call that asks for an overview gets its instants as thumbnails on sheets,
 * several to an image, through `video-overview.ts`.
 * @module @neo/tool-fs/src/read-video
 */

import { basename, extname } from 'node:path'
import type { Context } from '@neo/cordis'
import type { AttachmentStore } from '@neo/attachment'
import { createUserMessage } from '@neo/llm'
import type { ContentBlock } from '@neo/llm'
import { defineTool } from '@neo/tools'
import type { GenericCallView } from '@neo/tools'
import type {} from '@neo/fs'
import { speechTimeoutMs, TRANSCRIPT_SCHEMA } from './audio-speech.ts'
import type { SpeechOptions } from './audio-speech.ts'
import { assertImageCapableRoute, IMAGE_VALUE_SCHEMA, imageRefFromValue, imageValueFromRef } from './read-image.ts'
import type { ImageReadValue } from './read-image.ts'
import { resolveRegularReadTarget } from './read-target.ts'
import { formatSeconds, frameSpan, frameTimes, spanText } from './video-frames.ts'
import type { FrameSample, FrameSpan, ReadCaution, VideoFacts } from './video-frames.ts'
import { OVERVIEW_DEFAULT_FRAMES, OVERVIEW_DEFAULT_WIDTH, OVERVIEW_MAX_FRAMES, overviewListing, storeSheets } from './video-overview.ts'
import type { SheetTiles, StoredSheet } from './video-overview.ts'
import { SHEET_MAX_TILES } from './video-sheets.ts'
import { CUT_MIN_GAP_SECONDS, cutSearchLimit, shotTimes, strongestCuts } from './video-shots.ts'
import { openMediaJob, takeMediaTurn, withDeadline } from './media-programs.ts'
import type { MediaJob } from './media-programs.ts'
import { findCuts, grabFrame, probeVideo, sampleFrames, videoLength } from './video-programs.ts'
import type { FrameSize } from './video-programs.ts'
import { listOpening, soundLines, timeline, TRANSCRIPT_GAP_REASONS, transcribeRange } from './video-speech.ts'
import type { ImageListing, VideoSaid } from './video-speech.ts'

/**
 * Extensions `read_video` accepts, each with the one container parser ffmpeg is
 * allowed to use for it. Forcing the parser is what keeps a playlist renamed to
 * `.mp4` from being followed to other files.
 */
const VIDEO_DEMUXERS: Readonly<Record<string, string>> = {
  '.mp4': 'mov',
  '.m4v': 'mov',
  '.mov': 'mov',
  '.mkv': 'matroska',
  '.webm': 'matroska',
  '.avi': 'avi',
}

/** Frames returned when the call names no count. */
export const VIDEO_DEFAULT_FRAMES = 8

/** Most frames one call returns; each is an image the model keeps in context. */
export const VIDEO_MAX_FRAMES = 20

/** Frame width in pixels when the call names none: wide enough for 20-pixel text of a 720p screen recording. */
export const VIDEO_DEFAULT_WIDTH = 896

/** The width the description names for the text of a screen recording: the narrowest measured that read 14-pixel text of a 1080p screen. */
const SCREEN_TEXT_WIDTH = 1280

/** Narrowest frame the tool produces. */
const VIDEO_MIN_WIDTH = 160

/** Widest frame the tool produces. */
const VIDEO_MAX_WIDTH = 1920

/**
 * Most pixels a picture may have, unless the deployment's image limit is lower:
 * room for 4K in its common shapes (3840x2160, 4096x2160, 3840x2400). A file of
 * a few kilobytes can declare any size, and what a decoder allocates follows it.
 */
export const VIDEO_MAX_PIXELS = 4096 * 2304

/**
 * Time (ms) a call has for its frames: a probe, one pass over the frame timestamps, the search for picture changes,
 * and one short decode per frame. It is the tool's cooperative budget where the deployment does not transcribe, and
 * where it does, the part of that budget the tool holds its frames to by itself.
 */
export const VIDEO_TIMEOUT_MS = 120_000

/**
 * Time (ms) a read keeps back from the transcription of its range, to hand over what it has before the tool's own
 * time is up: a result that comes later than that is replaced by a timeout, frames and all. A program told to stop
 * has two seconds to end before it is killed, and the scratch file is removed after it.
 */
export const TRANSCRIPT_RETURN_MARGIN_MS = 5_000

/**
 * Seconds of video a read searches for picture changes unless the deployment
 * says otherwise, stated for 1280x720 at 30 frames a second. The search took
 * about 4.5 seconds a minute of such video on the reference host under load.
 */
export const VIDEO_DEFAULT_CUT_SEARCH_SECONDS = 300

/**
 * Most seconds of video a deployment may have a read search for picture changes, stated like the default. The
 * search has half of the call's time at the most, so a larger budget would only promise a search that cannot
 * finish: an hour of such video in a minute is already more than four times as fast as the reference host searched.
 */
export const VIDEO_MAX_CUT_SEARCH_SECONDS = 3600

/** Most picture changes one result lists: the strongest ones. */
export const VIDEO_LISTED_CUTS = 40

/**
 * The share of the time a call has left that its search for picture changes may take. The rest is for listing the
 * frames and decoding them, so a search that outruns its share costs the read its placement by shot and not its
 * frames.
 */
const CUT_SEARCH_TIME_SHARE = 0.5

/** What a read found out about the video besides its frames. */
export interface VideoFindings extends VideoSaid {
  /** Set when the file was not read cleanly, so that it may be incomplete. */
  caution?: ReadCaution
  /**
   * Where the picture changes abruptly within the range, in seconds from the start of the video, ascending: the
   * strongest {@link VIDEO_LISTED_CUTS} at most. Set when the range was searched; its frames are then placed by
   * these changes, and evenly when it lists none or the search did not finish.
   */
  cuts?: number[]
  /** How many picture changes were found in all; set when that is more than `cuts` lists. */
  cutCount?: number
  /**
   * False when the search for picture changes stopped before the end of the range, because the program failed or
   * ran out of the time it had. The frames are then evenly spaced, and `cuts` holds what was found until then.
   * Absent when the search reached the end of the range, and when the range was not searched.
   */
  isCutSearchComplete?: boolean
  /**
   * True when the range held at least as many picture changes as the read was asked for frames, and so more shots
   * than frames: the frames then follow the strongest changes and some shots have none. Absent otherwise.
   */
  hasMoreShotsThanFrames?: boolean
  /**
   * The longest range of this video that is searched for picture changes, in seconds. Set when the range asked
   * for is longer than that, so that its frames are evenly spaced; only a read that places more than one frame
   * reports it, since one frame is placed without a search.
   */
  cutSearchLimitSeconds?: number
}

/** The canonical outcome declared by the `read_video` output schema. */
export interface VideoReadValue extends VideoFindings {
  path: string
  video: VideoFacts
  /** One entry per image of a read by frames, in order; empty for an overview, whose images are its sheets. */
  frames: (FrameSpan & { image: ImageReadValue['image'] })[]
  /** The sheets of an overview, in the order they follow as images; absent for a read by frames. */
  sheets?: StoredSheet[]
}

/** What the deployment fixes for the tool. */
export interface ReadVideoOptions {
  /**
   * Speech recognition as the deployment configured it, the same `read_audio` is given. With it a read transcribes
   * the range it samples, unless the call says not to; without it the sound of a video is not read.
   */
  speech?: SpeechOptions
  /**
   * Seconds of 1280x720 video at 30 frames a second that one read may search for picture changes; a non-negative
   * integer of at most {@link VIDEO_MAX_CUT_SEARCH_SECONDS}, and 0 for a deployment that places every frame evenly.
   */
  cutSearchSeconds: number
}

/** The argument a deployment with a speech recognizer adds to the tool. */
const TRANSCRIPT_PARAMETER = {
  transcript: { type: 'boolean', description: 'Whether to transcribe what is said in the range. Defaults to true.' },
} as const

/** How an output schema declares when a frame was on screen. */
const FRAME_SPAN_SCHEMA = {
  atSeconds: { type: 'number', required: true },
  untilSeconds: { type: 'number' },
} as const

/** Validated `read_video` arguments after defaulting. */
interface VideoRequest {
  demuxer: string
  start: number
  end: number | undefined
  frames: number
  /** The width of a frame, or of a whole sheet in an overview. */
  width: number
  /** True when the instants are to come as thumbnails on sheets. */
  overview: boolean
  /** False when the call asked for the frames alone. */
  transcript: boolean
}

/**
 * Map a model-supplied path to the container parser its extension selects.
 * @param filePath - the raw `file_path` argument (not yet resolved).
 * @returns the ffmpeg demuxer name, or undefined when the path does not claim a supported video.
 */
export function videoDemuxerForPath(filePath: string): string | undefined {
  return VIDEO_DEMUXERS[extname(filePath).toLowerCase()]
}

/**
 * The line of the envelope that says how the frames were placed.
 * @param findings - what the read found out about the picture changes of the range.
 * @returns the line, led by a line feed; empty for a read that looked for no change and had no reason to say so.
 */
function placementLine(findings: VideoFindings): string {
  const { cuts, cutSearchLimitSeconds } = findings
  if (cutSearchLimitSeconds !== undefined) {
    // No range shorter than two gaps is searched, so a limit under that is nothing to narrow the range to.
    const offer = cutSearchLimitSeconds < 2 * CUT_MIN_GAP_SECONDS ? '' : ' Over a range that short, frames follow the picture changes.'
    return `\nPicture changes were not looked for, so frames are evenly spaced: the range is longer than the ${formatSeconds(cutSearchLimitSeconds)} `
      + `searched in this video.${offer}`
  }
  if (cuts === undefined) return ''
  const found = findings.cutCount ?? cuts.length
  const times = cuts.map(formatSeconds).join(', ')
  if (findings.isCutSearchComplete === false) {
    const stopped = '\nThe search for picture changes stopped before the end of the range, so frames are evenly spaced.'
    if (cuts.length === 0) return stopped
    return `${stopped} Found before it stopped: ${times}${found > cuts.length ? ` (the ${cuts.length} strongest of ${found})` : ''}.`
  }
  if (cuts.length === 0) return '\nNo abrupt picture change was found away from the ends of the range; frames are evenly spaced.'
  const counted = found > cuts.length ? ` (the ${cuts.length} strongest of ${found})` : ` (${found} in all)`
  const changes = found === 1 ? `Picture change found at ${times}` : `Picture changes found at ${times}${counted}`
  return findings.hasMoreShotsThanFrames === true
    ? `\n${changes}; with more shots than frames, the frames follow the strongest changes and some shots have none.`
    : `\n${changes}; frames are placed one per shot, more in the longer shots.`
}

/**
 * What the facts of a video say about its sound.
 * @param video - the probed facts.
 * @param findings - what the read has to tell about the sound of its range.
 * @param canTranscribe - true when `read_audio` can be called for the sound.
 * @returns the words: no track, a track the read goes on to tell about, or one it left out.
 */
function soundWords(video: VideoFacts, findings: VideoFindings, canTranscribe: boolean): string {
  if (!video.hasAudio) return 'no audio track'
  if (findings.transcript !== undefined || findings.untranscribed !== undefined) return 'with an audio track'
  return `with an audio track (not included${canTranscribe ? '; read_audio transcribes it' : ''})`
}

/**
 * How the envelope announces the frames of a read and lists their times.
 * @param frames - when each frame that follows was on screen, in ascending order; at least one.
 * @param transcript - what is said in the range, when it was transcribed.
 * @returns the announcement and the list, one numbered line per frame.
 */
function frameListing(frames: readonly FrameSpan[], transcript: VideoFindings['transcript']): ImageListing {
  const following = frames.length === 1
    ? `1 frame follows as an image, with its time in seconds in a band above the picture${listOpening('the frame, numbered', transcript)}`
    : `${frames.length} frames follow as images, in this order, each with its time in seconds in a band above the picture${listOpening('the frames, numbered', transcript)}`
  const listed = frames.map((frame, index) => ({ atSeconds: frame.atSeconds, line: `${index + 1}. ${spanText(frame)}` }))
  return { following, lines: timeline(listed, transcript) }
}

/**
 * Format a video read as the model-facing envelope ahead of its images.
 * @param displayPath - the backend-resolved path rendered in the envelope's `<path>` element.
 * @param video - the probed facts to summarize.
 * @param frames - when each frame that follows was on screen, in ascending order; at least one, unless the read is
 *   an overview.
 * @param findings - what else the read found out: a file not read cleanly, the picture changes of the range, and
 *   what is said in it.
 * @param canTranscribe - true when `read_audio` can be called for the sound.
 * @param sheets - the thumbnails of each sheet of an overview, which then follow in place of frames.
 * @returns the model-facing envelope; the frames or the sheets follow as image blocks in the listed order.
 */
export function formatVideoReadOutput(
  displayPath: string, video: VideoFacts, frames: readonly FrameSpan[], findings: VideoFindings = {}, canTranscribe = false,
  sheets: readonly SheetTiles[] = [],
): string {
  const { caution, transcript } = findings
  const rate = video.frameRate === undefined ? '' : `, ${video.frameRate} fps`
  const warning = caution === undefined
    ? ''
    : `\nWarning: the file was not read cleanly (${caution.complaint}); it may be incomplete. Its last readable frame is at ${formatSeconds(caution.lastFrameSeconds)}, `
      + 'and whatever is listed past that time is that frame again, not what the video held then.'
  const listing = sheets.length === 0 ? frameListing(frames, transcript) : overviewListing(sheets, transcript)
  const facts = `${video.codec} video, ${video.width}x${video.height} px${rate}, ${formatSeconds(video.durationSeconds)}, ${soundWords(video, findings, canTranscribe)}`
  return `<path>${displayPath}</path>
<type>video</type>
<content>
${facts}${warning}${placementLine(findings)}${soundLines(findings)}
${listing.following}
${listing.lines.join('\n')}
</content>`
}

/**
 * Project one canonical video read into its model-facing envelope and images.
 * @param value - the canonical video-read outcome.
 * @param canTranscribe - true when `read_audio` can be called for the sound.
 * @returns the content blocks used by native and nested dispatches: the envelope, then the frames or the sheets.
 */
function videoReadContent(value: VideoReadValue, canTranscribe: boolean): ContentBlock[] {
  const sheets = value.sheets ?? []
  return [
    { type: 'text', text: formatVideoReadOutput(value.path, value.video, value.frames, value, canTranscribe, sheets) },
    ...[...value.frames, ...sheets].map((shown): ContentBlock => ({ type: 'image', attachment: imageRefFromValue(shown.image) })),
  ]
}

/** The `read_video` arguments as the tool runtime hands them over. */
interface VideoArgs {
  file_path: string
  start?: number
  end?: number
  frames?: number
  width?: number
  overview?: boolean
  /** Declared only where the deployment has a speech recognizer. */
  transcript?: boolean
}

/** What a call may ask for, and gets when it does not say: one set for a read by frames, one for an overview. */
interface VideoBounds {
  /** The most frames one call returns. */
  maxFrames: number
  /** Frames returned when the call names no count. */
  frames: number
  /** Width in pixels when the call names none. */
  width: number
  /** How many of them one image of the result holds. */
  perImage: number
  /** What a deployment that accepts fewer images in a message is told the bound is. */
  fewer: string
}

/** The bounds of a read that returns one image per frame. */
const FRAME_BOUNDS: VideoBounds = {
  maxFrames: VIDEO_MAX_FRAMES,
  frames: VIDEO_DEFAULT_FRAMES,
  width: VIDEO_DEFAULT_WIDTH,
  perImage: 1,
  fewer: ' (the most images this deployment accepts in one message)',
}

/** The bounds of an overview, whose frames are thumbnails on sheets. */
const OVERVIEW_BOUNDS: VideoBounds = {
  maxFrames: OVERVIEW_MAX_FRAMES,
  frames: OVERVIEW_DEFAULT_FRAMES,
  width: OVERVIEW_DEFAULT_WIDTH,
  perImage: SHEET_MAX_TILES,
  fewer: ' (what fits on the images this deployment accepts in one message)',
}

/**
 * Validate the value constraints the schema DSL does not express, before any I/O.
 * The tool runtime has already refused non-finite numbers and non-integer `frames`/`width`.
 * @param args - the arguments of the call.
 * @param maxImages - how many images the deployment accepts in one message; a call returns no more frames, and an
 *   overview no more sheets.
 */
function parseVideoArgs(args: VideoArgs, maxImages: number): VideoRequest {
  if (args.file_path.trim().length === 0) throw new Error('file_path must be a non-empty string')
  const demuxer = videoDemuxerForPath(args.file_path)
  if (demuxer === undefined) {
    throw new Error(`cannot read "${args.file_path}": read_video only accepts MP4/M4V/MOV/MKV/WebM/AVI paths`)
  }
  const start = args.start ?? 0
  if (start < 0) throw new Error('start must be a number of seconds, zero or more')
  if (args.end !== undefined && args.end < start) {
    throw new Error('end must be a number of seconds, not less than start')
  }
  const overview = args.overview ?? false
  const bounds = overview ? OVERVIEW_BOUNDS : FRAME_BOUNDS
  const mostFrames = Math.min(bounds.maxFrames, maxImages * bounds.perImage)
  const frames = args.frames ?? Math.min(bounds.frames, mostFrames)
  if (frames < 1 || frames > mostFrames) {
    throw new Error(`frames must be an integer between 1 and ${mostFrames}${mostFrames < bounds.maxFrames ? bounds.fewer : ''}`)
  }
  const width = args.width ?? bounds.width
  if (width < VIDEO_MIN_WIDTH || width > VIDEO_MAX_WIDTH) {
    throw new Error(`width must be an integer between ${VIDEO_MIN_WIDTH} and ${VIDEO_MAX_WIDTH}`)
  }
  return { demuxer, start, end: args.end, frames, width, overview, transcript: args.transcript ?? true }
}

/**
 * Decode each sampled frame and commit it as an image, within what the
 * deployment accepts for one image and for one message.
 * @param job - the programs, guards and refusal wording of this call.
 * @param samples - the frames to decode, in ascending order.
 * @param size - what bounds the image of a frame.
 * @param attachments - where the frames are stored, and the limits they must fit.
 * @returns the stored frames, in order; a frame the decoder gives no picture for is left out.
 */
async function storeFrames(job: MediaJob, samples: readonly FrameSample[], size: FrameSize, attachments: AttachmentStore): Promise<VideoReadValue['frames']> {
  const { maxImageBytes, maxMessageImageBytes } = attachments.imageLimits
  const frames: VideoReadValue['frames'] = []
  let messageBytes = 0
  for (const sample of samples) {
    const data = await grabFrame(job, sample, size, maxImageBytes)
    if (data.byteLength === 0) continue
    messageBytes += data.byteLength
    if (messageBytes > maxMessageImageBytes) {
      throw new Error(`${job.refusal}: its frames exceed the ${maxMessageImageBytes} bytes of images this deployment accepts in one message; ask for fewer frames or a smaller width`)
    }
    // Persist before returning: every image block must reference a durably committed object.
    const ref = await attachments.saveImage({
      data,
      mediaType: 'image/jpeg',
      name: `${basename(job.displayPath)} at ${formatSeconds(sample.atSeconds)}.jpg`,
    })
    frames.push({ ...frameSpan(sample), image: imageValueFromRef(ref) })
  }
  return frames
}

/** The instants a read samples, and what choosing them found out. */
interface FramePlacement extends Omit<VideoFindings, 'caution'> {
  /** The instants to sample, in ascending order. */
  instants: number[]
}

/** What bounds the frames of one call, and its search for picture changes. */
interface FrameTimeBounds {
  /** The deployment's budget for the search, in seconds of 1280x720 video at 30 frames a second; 0 turns the search off. */
  budgetSeconds: number
  /**
   * When the call runs out of the time it has for its frames ({@link VIDEO_TIMEOUT_MS} from the start of `execute`),
   * on the clock of `performance.now()`. The tool ends its frames by this instant itself, the wait for its turn
   * included: `@neo/tool-call-timeout-policy` ends a call at the end of the time the tool declares, which is later
   * where the deployment transcribes, and a composition may not mount that policy at all. The search for picture
   * changes is measured against the same instant.
   */
  deadlineAt: number
}

/**
 * Choose the instants of a read: one per shot when the range is searched for
 * picture changes and has some, the midpoints of equal slices otherwise. A
 * range is searched when it has more than one frame to place, is long enough
 * to hold a change away from both of its ends, and is no longer than the
 * deployment's budget allows for this video, give or take a fraction of a
 * second. The search may take {@link CUT_SEARCH_TIME_SHARE} of the time the
 * call has left when it starts, and is not started when none is left; one
 * that does not reach the end of the range says nothing of the rest of it, so
 * the frames are then spaced evenly.
 * @param job - the programs, guards and refusal wording of this call.
 * @param video - the probed facts; the size and the rate of the picture set how long a range is searched.
 * @param request - the validated arguments.
 * @param end - where the range ends, in seconds.
 * @param bounds - the deployment's search budget, and when the call runs out of time for its frames.
 * @returns the instants, with the changes found or the limit that kept the range from being searched.
 */
async function placeFrames(
  job: MediaJob, video: VideoFacts, request: VideoRequest, end: number, bounds: FrameTimeBounds,
): Promise<FramePlacement> {
  const { start, frames } = request
  const even = frameTimes(start, end, frames)
  if (frames === 1 || end - start < 2 * CUT_MIN_GAP_SECONDS || bounds.budgetSeconds === 0) return { instants: even }
  const limit = cutSearchLimit(video, bounds.budgetSeconds)
  // Whole seconds: a video said to run five minutes usually runs a few frames more.
  if (Math.floor(end - start) > limit) return { instants: even, cutSearchLimitSeconds: limit }
  const search = await findCuts(job, start, end, (bounds.deadlineAt - performance.now()) * CUT_SEARCH_TIME_SHARE)
  const cuts = strongestCuts(search.cuts, VIDEO_LISTED_CUTS).map(cut => cut.atSeconds)
  const found = { cuts, ...search.count > cuts.length ? { cutCount: search.count } : {} }
  if (!search.isComplete) return { instants: even, ...found, isCutSearchComplete: false }
  // As many changes as frames asked for are one shot more than there are frames, whatever comes of each frame later.
  const crowded = search.count >= frames ? { hasMoreShotsThanFrames: true } : {}
  return { instants: shotTimes(search.cuts, start, end, frames), ...found, ...crowded }
}

/**
 * Where the range of a read ends.
 * @param request - the validated arguments.
 * @param video - the probed facts.
 * @returns the `end` asked for, or the end of the video when that comes first or none was asked for.
 */
function rangeEnd(request: VideoRequest, video: VideoFacts): number {
  return Math.min(request.end ?? video.durationSeconds, video.durationSeconds)
}

/**
 * Everything a read does with the media programs: probe the file, place the
 * instants of the range, and decode the frames on screen at them and store
 * them, each as an image or, for an overview, as thumbnails on sheets.
 * @param job - the programs, guards and refusal wording of this call.
 * @param request - the validated arguments.
 * @param attachments - where the images are stored, and the limits they must fit.
 * @param bounds - what bounds the search for picture changes.
 * @returns the facts, the stored frames or sheets and what else the read found out.
 */
async function readFrames(
  job: MediaJob, request: VideoRequest, attachments: AttachmentStore, bounds: FrameTimeBounds,
): Promise<Omit<VideoReadValue, 'path'>> {
  const probe = await probeVideo(job)
  const video: VideoFacts = { durationSeconds: await videoLength(job, probe), ...probe.stream }
  if (request.start >= video.durationSeconds) {
    throw new Error(`${job.refusal}: start (${formatSeconds(request.start)}) is at or past its end (${formatSeconds(video.durationSeconds)})`)
  }
  const end = rangeEnd(request, video)
  const { instants, ...placed } = await placeFrames(job, video, request, end, bounds)
  const { samples, caution } = await sampleFrames(job, probe.startSeconds, instants)
  const size = { width: request.width, video, maxPixels: attachments.imageLimits.maxImagePixels }
  const stored: Pick<VideoReadValue, 'frames' | 'sheets'> = request.overview
    ? { frames: [], sheets: await storeSheets(job, samples, size, attachments) }
    : { frames: await storeFrames(job, samples, size, attachments) }
  if (stored.frames.length === 0 && (stored.sheets ?? []).length === 0) {
    throw new Error(`${job.refusal}: no frame could be decoded between ${formatSeconds(request.start)} and ${formatSeconds(end)}`)
  }
  return { video, ...stored, ...caution === undefined ? {} : { caution }, ...placed }
}

/**
 * Wait for the turn of this read among all media work of the process and get
 * its frames, within the time a call has for them. When that runs out, the
 * wait is given up or the program that is running stopped, and the call ends
 * as a call that timed out does. A program that never ends therefore holds
 * the turn for no longer than that, however much time the tool declares for
 * the sound that follows.
 * @param job - the programs, guards and refusal wording of this call.
 * @param request - the validated arguments.
 * @param attachments - where the frames are stored, and the limits they must fit.
 * @param bounds - when the time of the frames runs out, and what bounds the search for picture changes.
 * @returns the facts, the stored frames and what else the read found out.
 */
async function readFramesInTime(
  job: MediaJob, request: VideoRequest, attachments: AttachmentStore, bounds: FrameTimeBounds,
): Promise<Omit<VideoReadValue, 'path'>> {
  const timed = withDeadline(job, bounds.deadlineAt)
  try {
    // One read at a time in the whole process, whoever asked: what a decoder takes is up to the file.
    return await takeMediaTurn('video', timed.job.exec.signal, () => readFrames(timed.job, request, attachments, bounds))
  } finally {
    timed.release()
  }
}

/**
 * Register the `read_video` tool into the given context. The composing plugin
 * owns the gate: `src/index.ts` calls this inside
 * `ctx.inject(['attachments', 'subprocess'], …)`, so the tool exists only while
 * frames can be durably stored and a program can be run.
 * @param ctx - the registration scope; execution uses its `fs`, `subprocess` and
 *   `attachments` services plus the optional `llm` service.
 * @param options - what the deployment fixed.
 */
export function applyReadVideoTool(ctx: Context, options: ReadVideoOptions): void {
  const { speech, cutSearchSeconds } = options
  const canTranscribe = speech !== undefined
  // The time of the frames, and after it the time `read_audio` has for as much sound as one call transcribes.
  const timeoutMs = VIDEO_TIMEOUT_MS + (speech === undefined ? 0 : speechTimeoutMs(speech.maxSeconds))
  const sound = speech === undefined
    ? 'Audio is not included.'
    : `What is said in the range is transcribed and listed with the frames by time, for ranges of up to ${speech.maxSeconds} seconds; read_audio transcribes longer ones.`
  const sampled = cutSearchSeconds === 0 ? 'frames sampled evenly across it, or across a time range,' : 'frames from across it, or across a time range,'
  const placed = cutSearchSeconds === 0
    ? ''
    : ' Frames follow the changes of picture where the range is short enough to look for them, and are evenly spaced otherwise; each read says which.'
  const overview = `With overview, up to ${SHEET_MAX_TILES} frames share one image as thumbnails: enough to find where something happens before reading that range closely.`
  ctx.tools.register(defineTool({
    name: 'read_video',
    description: `Watch an MP4/M4V/MOV/MKV/WebM/AVI file: returns ${sampled} as images, each with its time in seconds in a band above the picture, with a numbered list of those times, plus its duration and size.${placed} ${overview} ${sound} Start with the whole video, then narrow the range to look closer. Requires the current model to accept image input and ffmpeg on the host.`,
    parameters: {
      file_path: { type: 'string', required: true, description: 'Path to the video file, resolved by the filesystem backend.' },
      start: { type: 'number', description: 'Start of the range to sample, in seconds. Defaults to 0.' },
      end: { type: 'number', description: 'End of the range to sample, in seconds. Defaults to the end of the video. Equal to start for the single frame at that instant.' },
      frames: {
        type: 'integer',
        description: `How many frames to return, 1 to ${VIDEO_MAX_FRAMES}. Defaults to ${VIDEO_DEFAULT_FRAMES}. With overview, 1 to ${OVERVIEW_MAX_FRAMES}, and ${OVERVIEW_DEFAULT_FRAMES} by default; a large overview of heavy video may not finish in time, so ask for fewer then.`,
      },
      width: {
        type: 'integer',
        description: `Frame width in pixels, ${VIDEO_MIN_WIDTH} to ${VIDEO_MAX_WIDTH}; frames are never enlarged. Defaults to ${VIDEO_DEFAULT_WIDTH}. Reading the text of a screen recording takes about ${SCREEN_TEXT_WIDTH}; the context cost of a frame grows with its area. With overview, the width of a whole sheet of four thumbnails across, ${OVERVIEW_DEFAULT_WIDTH} by default; a sheet is wider than asked only where its thumbnails would be narrower than their times.`,
      },
      overview: {
        type: 'boolean',
        description: `Whether to return the frames as thumbnails on sheets of up to ${SHEET_MAX_TILES}, one image a sheet, instead of one image each. Defaults to false.`,
      },
      ...speech === undefined ? {} : TRANSCRIPT_PARAMETER,
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          video: {
            type: 'object',
            additionalProperties: false,
            required: true,
            properties: {
              durationSeconds: { type: 'number', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
              frameRate: { type: 'number' },
              codec: { type: 'string', required: true },
              hasAudio: { type: 'boolean', required: true },
            },
          },
          frames: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: { ...FRAME_SPAN_SCHEMA, image: IMAGE_VALUE_SCHEMA },
            },
          },
          sheets: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                image: IMAGE_VALUE_SCHEMA,
                columns: { type: 'integer', required: true },
                tiles: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: FRAME_SPAN_SCHEMA } },
              },
            },
          },
          caution: {
            type: 'object',
            additionalProperties: false,
            properties: {
              complaint: { type: 'string', required: true },
              lastFrameSeconds: { type: 'number', required: true },
            },
          },
          cuts: { type: 'array', items: { type: 'number' } },
          cutCount: { type: 'integer' },
          isCutSearchComplete: { type: 'boolean' },
          hasMoreShotsThanFrames: { type: 'boolean' },
          cutSearchLimitSeconds: { type: 'number' },
          transcript: { type: 'object', additionalProperties: false, properties: TRANSCRIPT_SCHEMA },
          untranscribed: {
            type: 'object',
            additionalProperties: false,
            properties: {
              reason: { type: 'string', required: true, enum: [...TRANSCRIPT_GAP_REASONS] },
              detail: { type: 'string', required: true },
              maxSeconds: { type: 'number' },
            },
          },
        },
      },
      render: (_args, value) => videoReadContent(value, canTranscribe),
    },
    timeoutMs,
    // Not declared concurrency-safe: sibling calls would only wait for each other inside `takeMediaTurn`.
    async execute(args: VideoArgs, exec) {
      const startedAt = performance.now()
      // The frames, and the search for picture changes among them, have the time of the frames, whatever the sound adds to the call.
      const bounds: FrameTimeBounds = { budgetSeconds: cutSearchSeconds, deadlineAt: startedAt + VIDEO_TIMEOUT_MS }
      // Every gate runs before any filesystem or process I/O.
      const attachments = ctx.get('attachments')
      if (attachments === undefined) {
        throw new Error(`cannot read "${args.file_path}" as a video: no attachment service is mounted`)
      }
      const { maxImagePixels, maxImagesPerMessage, mediaTypes } = attachments.imageLimits
      const request = parseVideoArgs(args, maxImagesPerMessage)
      if (!mediaTypes.includes('image/jpeg')) {
        throw new Error(`cannot read "${args.file_path}" as a video: JPEG images are not accepted by this deployment`)
      }
      await assertImageCapableRoute(ctx, exec, args.file_path, 'video')

      const { target } = await resolveRegularReadTarget(ctx, exec, args.file_path)
      const job = await openMediaJob(ctx, exec, {
        medium: 'video',
        demuxer: request.demuxer,
        processPath: ctx.fs.processPath(target),
        displayPath: target.displayPath,
        maxPixels: Math.min(maxImagePixels, VIDEO_MAX_PIXELS),
      })
      const read = await readFramesInTime(job, request, attachments, bounds)
      // The frames are stored by now: what the sound comes to adds to the read, or leaves it as it is. The rest of the
      // tool's time is the sound's alone.
      const said = speech === undefined || !request.transcript
        ? {}
        : await transcribeRange(
          job, speech, read.video, { startSeconds: request.start, endSeconds: rangeEnd(request, read.video) },
          startedAt + timeoutMs - TRANSCRIPT_RETURN_MARGIN_MS,
        )
      const value: VideoReadValue = { path: target.displayPath, ...read, ...said }
      if (exec.parent !== undefined) {
        exec.deferContext(createUserMessage({
          content: videoReadContent(value, canTranscribe),
          source: { kind: 'plugin', plugin: 'tool-fs' },
        }))
      }
      return value
    },
    // Pure display: a generic card in the read family with a follow-along location on the video file.
    presentCall(args): GenericCallView {
      return {
        card: 'generic',
        title: `Read video ${args.file_path}`,
        kind: 'read',
        locations: [{ path: args.file_path }],
      }
    },
  }))
}
