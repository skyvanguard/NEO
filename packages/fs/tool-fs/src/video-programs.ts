/**
 * What `read_video` asks of the host's ffprobe and ffmpeg. Four things over
 * the file: its facts, the timestamp of every frame, where its picture
 * changes, and one frame as a JPEG. And one over frames already decoded: a
 * sheet of them, for an overview. `media-programs.ts` finds the programs,
 * bounds them and runs them.
 * @module @neo/tool-fs/src/video-programs
 */

import { unlikeFrames } from './jpeg-frame.ts'
import { runMediaProgram, statedLength, unreadableError } from './media-programs.ts'
import type { MediaJob } from './media-programs.ts'
import { fitLabelledWidth, timeLabel } from './time-label.ts'
import type { PictureSize, UniformCut } from './time-label.ts'
import { createFrameIndex, createTimestampReader, formatSeconds, parseVideoProbe, secondsText } from './video-frames.ts'
import type { FrameSample, ReadCaution, VideoProbe } from './video-frames.ts'
import { tileFilter } from './video-sheets.ts'
import { createCutList, createSceneReader } from './video-shots.ts'
import type { SceneCut } from './video-shots.ts'

/** How long the last frame counts as on screen when the file states neither a duration nor a frame rate. */
const UNRATED_FRAME_SECONDS = 0.001

/**
 * The longest a video is taken to run, in seconds: about 115 days. Every instant of a read lies within the length
 * of its video, so this bounds them all, far below the 1e21 from which a number is written with an exponent. The
 * digits drawn above a frame and the ones in the list ahead of the frames are then the same text.
 */
export const VIDEO_MAX_SECONDS = 10_000_000

/**
 * Side in pixels of the square every picture is scaled to before it is compared with the one before it. A cut shows
 * at any size and in any shape, and a size that does not follow the picture's own keeps a very tall or very wide
 * one from being enlarged: scaled to 160 wide at its own shape, a picture of 8x65500 took 504 MB.
 */
const CUT_SEARCH_SIDE = 160

/** Lowest `scene` score, on ffmpeg's scale of 0 to 1, that counts as a cut. */
const CUT_MIN_SCORE = 0.1

/** The most pixels a JPEG image has along either side, as ffmpeg's encoder takes it. */
export const JPEG_MAX_SIDE = 65500

/** What bounds the image of a frame. */
export interface FrameSize {
  /** The widest the picture may be, in pixels; a narrower video is not enlarged. */
  width: number
  /** The size of the video's picture as displayed, in pixels. */
  video: PictureSize
  /** The most pixels the image may have, the band above the picture included. */
  maxPixels: number
}

/** What a search for the picture changes of a range found. */
export interface CutSearch {
  /** The cuts held, in ascending order of time: merged, inside the range and bounded, as a `CutList` holds them. */
  cuts: SceneCut[]
  /** How many cuts the range showed, those the bounded list no longer holds included. */
  count: number
  /**
   * False when the pass stopped before the end of the range, because the program failed or was still running
   * after the time it was given: nothing is then known of the rest of the range.
   */
  isComplete: boolean
}

/** The frames to decode for a read, and whether listing them went cleanly. */
export interface FrameSampling {
  /** The distinct frames on screen at the sampled instants, in ascending order; empty when the video lists none. */
  samples: FrameSample[]
  /** Set when ffprobe complained while listing a file it still read to the end. */
  caution?: ReadCaution
}

/**
 * Ask ffprobe what the file holds.
 * @param job - the programs, guards and refusal wording of this call.
 * @returns the facts of the first video stream, the stated duration and the container's start time.
 */
export async function probeVideo(job: MediaJob): Promise<VideoProbe> {
  const probe = await runMediaProgram(job, job.ffprobe, [
    ...job.guards,
    '-show_entries', 'format=duration,start_time:stream=codec_type,codec_name,width,height,sample_aspect_ratio,avg_frame_rate,duration:stream_side_data=rotation',
    '-of', 'json', job.input,
  ])
  // Some decoders fail the probe over the bound; others let it finish with no picture size.
  if (probe.isOverPixelLimit) throw new Error(job.pixelRefusal)
  if (probe.exitCode !== 0) throw unreadableError(job, probe.diagnostic)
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
  const listing = await runMediaProgram(job, job.ffprobe, [
    ...job.guards, '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,dts_time', '-of', 'csv=p=0', job.input,
  ], {
    sink: (chunk) => {
      reader.push(chunk)
      return true
    },
  })
  if (listing.exitCode !== 0) throw unreadableError(job, listing.diagnostic)
  reader.end()
  return listing.diagnostic
}

/**
 * How long the video runs, in seconds from the container's start; at most
 * {@link VIDEO_MAX_SECONDS}. A file that states more than that is taken to
 * state nothing, and one whose frames run past it is refused.
 * @param job - the programs, guards and refusal wording of this call.
 * @param probe - what the probe established.
 * @returns the stated duration, or the one its frames show when the file states none that can be believed.
 */
export async function videoLength(job: MediaJob, probe: VideoProbe): Promise<number> {
  const stated = statedLength(job, probe)
  if (stated !== undefined && stated <= VIDEO_MAX_SECONDS) return stated
  // A file written to a pipe, as a browser's recorder writes it, states no duration: its frames show how far it goes.
  let last = Number.NEGATIVE_INFINITY
  await listFrameTimes(job, probe.startSeconds, (frameSeconds) => {
    if (frameSeconds > last) last = frameSeconds
  })
  // The last frame stays on screen for one frame interval, or for an instant when the file states no rate either.
  const measured = last + (probe.stream.frameRate === undefined ? UNRATED_FRAME_SECONDS : 1 / probe.stream.frameRate)
  if (!(measured > 0 && measured <= VIDEO_MAX_SECONDS)) throw new Error(`${job.refusal}: its duration could not be determined`)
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
 * Find where the picture changes abruptly in a range, by decoding it at a
 * small fixed size and comparing each picture with the one before it, in
 * colour: on brightness alone, a cut between two pictures that are equally
 * bright is not seen. Frames no other frame is built from are not decoded
 * (`-skip_frame noref`): a cut still shows at the next frame that is. A pass
 * that fails, or that is still running after `maxMs`, does not fail the read:
 * it gives the cuts it printed until then and says that it did not finish.
 * With no time to run in, the program is not started and the search is one
 * that did not finish.
 * @param job - the programs, guards and refusal wording of this call.
 * @param start - where the range starts, in seconds from the start of the video.
 * @param end - where the range ends, in seconds from the start of the video.
 * @param maxMs - how long the pass may run, in milliseconds; zero or less when the call has no time left.
 * @returns the cuts found, and whether the pass reached the end of the range.
 */
export async function findCuts(job: MediaJob, start: number, end: number, maxMs: number): Promise<CutSearch> {
  const warn = (found: number, reason: string): void => {
    job.ctx.logger.warn('read_video: the search for picture changes in "%s" stopped after %d were found: %s', job.displayPath, found, reason)
  }
  if (maxMs <= 0) {
    warn(0, 'the call had no time left to start it')
    return { cuts: [], count: 0, isComplete: false }
  }
  const list = createCutList(start, end)
  const reader = createSceneReader(start, list.add)
  // Seeking ahead of the input makes the printed times count from `start`.
  const pass = await runMediaProgram(job, job.ffmpeg, [
    '-nostdin', '-filter_threads', '1', ...job.guards, '-skip_frame', 'noref',
    '-ss', start.toFixed(6), '-t', (end - start).toFixed(6), '-i', job.input,
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', `scale=${CUT_SEARCH_SIDE}:${CUT_SEARCH_SIDE},format=rgb24,select='gte(scene,${CUT_MIN_SCORE})',metadata=print:key=lavfi.scene_score:file=-`,
    '-f', 'null', '-',
  ], {
    sink: (chunk) => {
      reader.push(chunk)
      return true
    },
    maxMs,
  })
  if (pass.isOverPixelLimit) throw new Error(job.pixelRefusal)
  // A pass stopped on its time ends with a code other than 0, like one that failed.
  const isComplete = pass.exitCode === 0
  // A program that was stopped may have been half way through a line.
  if (isComplete) reader.end()
  const search: CutSearch = { cuts: list.cuts(), count: list.count(), isComplete }
  if (isComplete) return search
  const failure = pass.diagnostic === '' ? 'the program gave no reason' : pass.diagnostic
  warn(search.count, pass.isOverTime ? `it was still running after the ${Math.round(maxMs)} ms it was given` : failure)
  return search
}

/**
 * The pixel formats a frame is handed to the JPEG encoder in: full range, at the chroma of its picture. Named
 * outright, they tell ffmpeg what the encoder takes before any frame is decoded. Left to itself, ffmpeg 8 and 9 open
 * the encoder on a guess when a seek gives no frame, the encoder refuses the guess, and a read that goes on without
 * that frame fails instead. The frames that do come out are what they were: 4:2:0 stays 4:2:0, 4:2:2 stays 4:2:2,
 * and a source in any other format takes the one of the list ffmpeg holds nearest to its own, which is 4:4:4 for RGB
 * and grey. Measured on ffmpeg 8.1, `yuv411p` comes out `yuvj422p` and `yuv410p` `yuvj420p`, with the list as without
 * it. These `yuvj` names are the ones ffmpeg 6.1 to 9.1 all take; in 6.1 the `mjpeg` encoder takes no others without
 * `-strict unofficial`.
 */
const FRAME_PIXEL_FORMATS = 'yuvj420p|yuvj422p|yuvj444p'

/**
 * The one pixel format every thumbnail of a sheet is encoded in, whatever the picture it was cut from. `tile` lays
 * out the pictures of one size and one pixel format: handed one that differs in either, ffmpeg sets its filters up
 * anew and the sheet starts over. A JPEG takes the chroma of its picture, so the thumbnails of a video whose pixel
 * format changes part way, 4:2:0 to 4:4:4 say, would otherwise differ.
 */
const THUMBNAIL_PIXEL_FORMAT = 'yuvj420p'

/**
 * The filters that scale a frame and write its time above it.
 * @param text - the time, as the list ahead of the images writes it.
 * @param size - what bounds the image, or the one size the frame is cut to with others.
 * @returns the filters, joined with commas.
 */
function frameFilters(text: string, size: FrameSize | UniformCut): string {
  if ('canvas' in size) {
    // An exact size, one pixel format and square pixels, none of which follows the picture ffmpeg decodes: every frame
    // cut this way comes out alike.
    const scaled = `scale=w=${size.picture.width}:h=${size.picture.height},format=${THUMBNAIL_PIXEL_FORMAT},setsar=1`
    return `${scaled},${timeLabel(text, size.picture.width, size.canvas).filters}`
  }
  const bounds = { maxPixels: size.maxPixels, maxSide: JPEG_MAX_SIDE }
  const width = fitLabelledWidth(text, size.video, Math.min(size.width, size.video.width), bounds)
  return `scale=w='min(${width},iw)':h=-2,format=${FRAME_PIXEL_FORMATS},${timeLabel(text, width).filters}`
}

/**
 * Decode one frame as a JPEG, with the instant it answers for written in a
 * band above the picture. The picture is as wide as asked for, and narrower
 * by as much as it takes for the image, band included, to be one a JPEG can
 * hold and the deployment accepts. A frame cut to a size it shares with
 * others, as the thumbnails of a sheet are, comes out at exactly that size.
 * @param job - the programs, guards and refusal wording of this call.
 * @param sample - the frame to decode, by its own timestamp.
 * @param size - what bounds the image, or the one size the frame is cut to with others.
 * @param maxBytes - the most bytes one image may have; a larger frame is refused.
 * @returns the JPEG bytes; empty when the decoder produced no picture at that timestamp.
 */
export async function grabFrame(job: MediaJob, sample: FrameSample, size: FrameSize | UniformCut, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let bytes = 0
  // Seeking to a frame's own timestamp decodes up to that frame and returns it. One thread each for the filters and the encoder.
  const grab = await runMediaProgram(job, job.ffmpeg, [
    '-nostdin', '-filter_threads', '1', ...job.guards, '-ss', Math.max(0, sample.frameSeconds).toFixed(6), '-i', job.input,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-frames:v', '1',
    '-vf', frameFilters(secondsText(sample.atSeconds), size),
    '-threads', '1', '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1',
  ], {
    sink: (chunk) => {
      bytes += chunk.byteLength
      if (bytes > maxBytes) return false
      chunks.push(chunk)
      return true
    },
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

/**
 * Put thumbnails on one sheet: a grid filled left to right and top to bottom,
 * with as many rows as they need. ffmpeg reads them from its standard input,
 * one JPEG after another, and may open nothing else. The thumbnails have to be
 * of one size and one pixel format: handed one that differs in either, ffmpeg
 * starts the sheet over, says nothing and exits with 0. So their frame headers
 * are compared first, and thumbnails that differ are refused instead of put
 * on a sheet that would leave some out. A sheet made from part of its input
 * is refused as well, whatever ffmpeg's exit code says: it would show fewer
 * thumbnails than the read lists.
 * @param job - the programs, guards and refusal wording of this call.
 * @param thumbnails - the JPEG bytes of each thumbnail, in the order they are read on the sheet; one at least, and
 *   no more than a sheet holds.
 * @param maxBytes - the most bytes one image may have; a larger sheet is refused.
 * @returns the JPEG bytes of the sheet.
 */
export async function tileSheet(job: MediaJob, thumbnails: readonly Uint8Array[], maxBytes: number): Promise<Uint8Array> {
  const unlike = unlikeFrames(thumbnails)
  if (unlike !== undefined) {
    throw new Error(`${job.refusal}: its thumbnails did not come out as pictures of one size and pixel format (${unlike}), so no sheet was made of them; read the range without overview`)
  }
  const chunks: Uint8Array[] = []
  let bytes = 0
  // The input is what this call's own ffmpeg encoded, and still a picture decoder's input: bounded and capped like
  // the file. One thread each for the decoder, the filters and the encoder, as for a frame.
  const pass = await runMediaProgram(job, job.ffmpeg, [
    '-filter_threads', '1', '-hide_banner', '-v', 'error', '-protocol_whitelist', 'pipe', '-max_pixels', String(job.maxPixels), '-threads', '1',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-an', '-sn', '-dn',
    '-vf', tileFilter(thumbnails.length), '-frames:v', '1',
    '-threads', '1', '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1',
  ], {
    input: Buffer.concat(thumbnails),
    sink: (chunk) => {
      bytes += chunk.byteLength
      if (bytes > maxBytes) return false
      chunks.push(chunk)
      return true
    },
  })
  if (pass.isCutShort) {
    throw new Error(`${job.refusal}: a sheet of its thumbnails is larger than the ${maxBytes} bytes this deployment accepts for one image; ask for a smaller width`)
  }
  if (pass.exitCode !== 0 || pass.isInputCut || bytes === 0) {
    throw new Error(`${job.refusal}: its thumbnails could not be put on a sheet${pass.diagnostic === '' ? '' : ` (${pass.diagnostic})`}`)
  }
  return Buffer.concat(chunks)
}
