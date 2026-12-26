/**
 * What `watch_video` asks of the host's ffprobe and ffmpeg: how long the
 * video runs, and one stretch of it encoded anew as a small clip. The clip is
 * what a model is sent, never the file: the sound, the subtitles, the chapters
 * and the metadata of the file stay behind, and so does every other stretch of
 * it. `media-programs.ts` finds the programs, bounds them and runs them, as it
 * does for `read_video`.
 * @module @neo/tool-fs/src/video-clip
 */

import { roundSeconds } from './audio-transcript.ts'
import { runMediaProgram, takeMediaTurn, withDeadline } from './media-programs.ts'
import type { MediaJob } from './media-programs.ts'
import type { PictureSize } from './time-label.ts'
import { formatSeconds } from './video-frames.ts'
import { probeVideo, videoLength } from './video-programs.ts'

/** The H.264 encoder a clip is made with; an ffmpeg built without it cuts none. */
const CLIP_ENCODER = 'libx264'

/** How ffmpeg reports an encoder its build does not have. */
const MISSING_ENCODER = /Unknown encoder/

/**
 * How ffmpeg reports, with `-abort_on empty_output_stream`, that the second output of a run was given no packet:
 * `[vost#1:0/copy] Empty output stream`, once the address it tags the line with is left out. The same words about
 * the first output, the clip, are another failure.
 */
const NO_PACKET = /\[[^\]]*#1:0[^\]]*\] Empty output stream/

/**
 * The most the longer side of a clip is to its shorter one: a widescreen picture, 16 to 9. A wider or taller video is
 * scaled until its longer side fits, so that no shape of video makes a clip of more pixels than a widescreen one.
 */
const CLIP_LONG_SIDE = { per: 16, of: 9 } as const

/** The media type a clip is stored under: Matroska, a container ffmpeg can write to a pipe. */
export const CLIP_MEDIA_TYPE = 'video/x-matroska'

/** A stretch of a video, in seconds from its start. */
export interface VideoRange {
  startSeconds: number
  endSeconds: number
}

/** What a call asks to have cut, and what the deployment bounds a clip by. */
export interface ClipRequest {
  /** Where the stretch starts, in seconds from the start of the video. */
  start: number
  /** Where it ends; undefined for as far as one call goes. */
  end: number | undefined
  /** The longest stretch one call cuts, in seconds. */
  maxSeconds: number
  /** The most pixels along the shorter side of a clip, which is its height for a video that is wider than tall. */
  height: number
  /** Frames a second of the clip. */
  fps: number
  /** The most bytes a clip may have. */
  maxBytes: number
}

/** The time a call has for its clip. */
export interface ClipTime {
  /** When it runs out, on the clock of `performance.now()`. */
  deadlineAt: number
  /** How long that is from the start of the call, in milliseconds; named in the refusal of a clip that was not ready. */
  budgetMs: number
}

/** A clip cut from a video, and what it holds. */
export interface CutClip {
  /** The clip: H.264 in Matroska, without sound. */
  data: Uint8Array
  /** How long the whole video runs, in seconds. */
  durationSeconds: number
  /** The stretch of the video the clip holds. */
  range: VideoRange
  /** The size of the clip's picture, in pixels. */
  size: PictureSize
  /**
   * What ffmpeg complained of while it read the stretch, when it complained and still ended well: one line, safe
   * to quote. The file may be damaged or cut short, and the clip then shows a still or a black picture where the
   * file gave none.
   */
  caution?: string
}

/** What one ffmpeg run made of a stretch. */
type EncodedClip = Pick<CutClip, 'data' | 'caution'>

/**
 * The opening of every refusal `watch_video` words itself. What the shared
 * process layer refuses about the file keeps that layer's own opening.
 * @param path - the path to name: the one the call gave, or the backend-resolved one once it is known.
 * @returns the opening, to be followed by a colon and the reason.
 */
export function watchRefusal(path: string): string {
  return `cannot watch "${path}"`
}

/**
 * How much a picture is scaled down to fit the box of a clip, as a fraction of whole numbers: a ratio in floating
 * point can fall a hair short of an even side and cost two pixels.
 * @param maxShortSide - the most pixels along the shorter side of a clip.
 * @param short - the shorter side of the video's picture, in pixels.
 * @param long - its longer side.
 * @returns the fraction to multiply a side by; one over one for a picture that fits.
 */
function clipScale(maxShortSide: number, short: number, long: number): { times: number; over: number } {
  const { per, of } = CLIP_LONG_SIDE
  const fits = { times: 1, over: 1 }
  // A picture more drawn out than the box is bounded by its longer side, any other by its shorter one.
  if (of * long > per * short) return of * long > per * maxShortSide ? { times: per * maxShortSide, over: of * long } : fits
  return short > maxShortSide ? { times: maxShortSide, over: short } : fits
}

/**
 * The size a clip comes out at. The picture is fitted into a box: its shorter
 * side is `maxShortSide` at the most and its longer side 16/9 of that, so an
 * upright video is bounded by its width and costs what the same video lying
 * on its side does. A picture that fits is not enlarged. Both sides are
 * rounded down to an even number, which the encoder needs, and are 2 at the
 * least.
 * @param maxShortSide - the most pixels along the shorter side of a clip.
 * @param video - the size of the video's picture as displayed, in pixels.
 * @returns the size of the clip's picture, in pixels.
 */
export function clipSize(maxShortSide: number, video: PictureSize): PictureSize {
  const { times, over } = clipScale(maxShortSide, Math.min(video.width, video.height), Math.max(video.width, video.height))
  const even = (side: number): number => Math.max(2, 2 * Math.trunc(side * times / over / 2))
  return { width: even(video.width), height: even(video.height) }
}

/**
 * The stretch one call cuts. Without an `end` it runs to the end of the video,
 * or as far as one call goes when that comes first. An `end` past the end of
 * the video is taken as that end, and a stretch that is then still longer
 * than one call goes is refused, not shortened: the caller asked about all of
 * it, and an answer about part of it would not say so. A stretch that leaves
 * no room for one picture of the clip is refused too, before ffmpeg is asked
 * for a clip of no length.
 * @param job - the refusal wording of this call.
 * @param request - the validated arguments and the deployment's bounds.
 * @param durationSeconds - how long the video runs.
 * @returns the stretch, to the millisecond.
 */
function clipRange(job: MediaJob, request: ClipRequest, durationSeconds: number): VideoRange {
  const { start, maxSeconds, fps } = request
  const refusal = watchRefusal(job.displayPath)
  const end = roundSeconds(Math.min(request.end ?? start + maxSeconds, durationSeconds))
  // Asked after the end is settled to the millisecond: a video that runs a hair past a whole second has nothing left there.
  if (end <= start) {
    throw new Error(`${refusal}: start (${formatSeconds(start)}) is at or past its end (${formatSeconds(durationSeconds)})`)
  }
  const stretch = `${formatSeconds(start)} to ${formatSeconds(end)}`
  const seconds = roundSeconds(end - start)
  if (seconds > maxSeconds) {
    throw new Error(
      `${refusal}: ${stretch} is ${formatSeconds(seconds)} of video, and one call watches ${maxSeconds} seconds at most; `
      + 'watch it in several calls, each over a range that short',
    )
  }
  // Up to the next millisecond, the finest a stretch is told in: what is compared is what the refusal says.
  const pictureSeconds = Math.ceil(1000 / fps) / 1000
  if (seconds < pictureSeconds) {
    throw new Error(
      `${refusal}: ${stretch} is shorter than one picture of a clip, which lasts ${formatSeconds(pictureSeconds)} at ${fps} pictures a second; `
      + 'ask for a longer range, with an earlier start if the video ends there',
    )
  }
  return { startSeconds: start, endSeconds: end }
}

/**
 * The filter graph that makes the pictures of a clip: the picture of the video
 * over a black base. The base lasts exactly the stretch and ticks at the
 * clip's rate, so the clock of a clip starts at zero and it has one picture
 * for each tick. `overlay` puts on each of them the last picture of the video
 * whose time is not past the tick. The picture on screen when the input
 * starts, which the seek hands over at a negative time, shows from the first
 * tick. The base shows for as long as the file has given no picture, which is
 * what a player shows of a file whose picture starts after its sound. The
 * last picture the file stores is held to the end (`eof_action=repeat`).
 *
 * The picture of the video is only scaled on its way to the base, every
 * picture of it, and `overlay` does the choosing. An `fps` filter ahead of
 * `scale` would leave fewer pictures to scale, and is left out for what it
 * does at the edges of what a file stores: it makes a picture for every tick
 * of a gap, and it drops a picture that is held from before the stretch to
 * the end of the file, which leaves the clip black.
 * @param seconds - how long the stretch is, as ffmpeg is told it.
 * @param size - the size of the clip's picture.
 * @param fps - the rate of the clip.
 * @returns the graph; its output is labelled `clip`.
 */
function clipGraph(seconds: string, size: PictureSize, fps: number): string {
  const { width, height } = size
  return [
    `color=c=black:s=${width}x${height}:r=${fps}:d=${seconds}[base]`,
    `[0:v:0]scale=${width}:${height}[picture]`,
    '[base][picture]overlay=eof_action=repeat[clip]',
  ].join(';')
}

/**
 * Where the input of a clip starts: half a picture of the clip after the
 * start of its stretch, so the tick of each picture falls at the middle of
 * the time that picture stands for.
 * @param startSeconds - where the stretch starts, in seconds from the start of the video.
 * @param fps - the rate of the clip.
 * @returns the time to seek to, as ffmpeg is told it.
 */
function clipSeek(startSeconds: number, fps: number): string {
  return (startSeconds + 1 / (2 * fps)).toFixed(6)
}

/**
 * Encode one stretch of the video as a clip, into memory. Only the first
 * video stream is taken, and it is always encoded anew: scaled to the clip's
 * size, at the clip's frame rate, as H.264 in Matroska. A clip that outgrows
 * `maxBytes` ends the program and is refused. ffmpeg ends well on a file it
 * could not read whole, and what it wrote about that goes back with the clip.
 * One that hands over no picture at all for the stretch, as an MP4 cut short
 * does past what it holds, is refused: ffmpeg says nothing of it, and the
 * base alone would make a black clip.
 *
 * Each picture of a clip stands for one tick of its rate, a quarter of a
 * second at four a second, and shows what was on screen at the middle of
 * that time: the input starts half a picture into the stretch
 * ({@link clipSeek}). What happens in the video is then seen within half a
 * picture of when it happened, where the start of the time would show it up
 * to a whole picture late, and a file whose first picture is stored a few
 * milliseconds after its start does not open its clip with a black one.
 * @param job - the programs, guards and refusal wording of this call.
 * @param range - the stretch to encode.
 * @param size - the size of the clip's picture.
 * @param request - the rate and the byte bound of the clip.
 * @returns the bytes of the clip, and what ffmpeg complained of when it did.
 */
async function encodeClip(job: MediaJob, range: VideoRange, size: PictureSize, request: ClipRequest): Promise<EncodedClip> {
  const chunks: Uint8Array[] = []
  let bytes = 0
  const seconds = (range.endSeconds - range.startSeconds).toFixed(6)
  // One thread each for the filters and the encoder, as for a frame.
  const run = await runMediaProgram(job, job.ffmpeg, [
    '-nostdin', '-abort_on', 'empty_output_stream', '-filter_threads', '1', '-filter_complex_threads', '1', ...job.guards,
    '-noaccurate_seek', '-ss', clipSeek(range.startSeconds, request.fps), '-i', job.input, '-t', seconds,
    '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    // The size is worked out here and handed over as two whole numbers, so the graph has nothing to compute from the file.
    '-filter_complex', clipGraph(seconds, size, request.fps), '-map', '[clip]',
    // `bitexact` leaves out what Matroska stamps a file with anew each time, so two cuts of one stretch are the same bytes.
    '-threads', '1', '-c:v', CLIP_ENCODER, '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-fflags', '+bitexact', '-f', 'matroska', 'pipe:1',
    // A second output, written nowhere, takes one packet of the picture as the file stores it. A file that is whole
    // hands one over wherever the stretch starts: the key picture the seek went back to, or the first one after the
    // start. A file that hands over none leaves that output empty, and `-abort_on` then fails a run that would have
    // ended well.
    '-map', '0:v:0', '-c', 'copy', '-frames:v', '1', '-f', 'null', '-',
  ], {
    sink: (chunk) => {
      bytes += chunk.byteLength
      if (bytes > request.maxBytes) return false
      chunks.push(chunk)
      return true
    },
  })
  if (run.isOverPixelLimit) throw new Error(job.pixelRefusal)
  const refusal = watchRefusal(job.displayPath)
  const stretch = `${formatSeconds(range.startSeconds)} to ${formatSeconds(range.endSeconds)}`
  if (run.isCutShort) {
    throw new Error(`${refusal}: the clip of ${stretch} is larger than the ${request.maxBytes} bytes this deployment accepts for one clip; ask for a shorter range`)
  }
  if (run.exitCode !== 0 && MISSING_ENCODER.test(run.diagnostic)) {
    throw new Error(`${refusal}: the ffmpeg of the host has no ${CLIP_ENCODER} encoder, which clips are made with; install an ffmpeg built with ${CLIP_ENCODER}`)
  }
  // The line is the last ffmpeg writes. Without this check the base alone would make a clip, black from end to end.
  if (run.exitCode !== 0 && NO_PACKET.test(run.closing)) {
    throw new Error(
      `${refusal}: the file gave nothing of its picture for ${stretch}, neither a picture stored there nor an earlier one to hold; `
      + 'it is probably cut short or damaged, and an earlier range may still be there to watch',
    )
  }
  if (run.exitCode !== 0 || bytes === 0) {
    throw new Error(`${refusal}: no clip could be cut of ${stretch}${run.diagnostic === '' ? '' : ` (${run.diagnostic})`}`)
  }
  // A file that states more than it holds, or holds what no decoder reads, still gives a clip: the base fills in for it.
  return { data: Buffer.concat(chunks), ...run.diagnostic === '' ? {} : { caution: run.diagnostic } }
}

/**
 * Everything a call does with the media programs: probe the file, settle the
 * stretch against its length, and encode that stretch.
 * @param job - the programs, guards and refusal wording of this call.
 * @param request - the validated arguments and the deployment's bounds.
 * @returns the clip and what it holds.
 */
async function cutClip(job: MediaJob, request: ClipRequest): Promise<CutClip> {
  const probe = await probeVideo(job)
  const durationSeconds = await videoLength(job, probe)
  const range = clipRange(job, request, durationSeconds)
  // In square pixels: the clip has them, whatever shape the file states for its own.
  const size = clipSize(request.height, probe.displaySize ?? probe.stream)
  const encoded = await encodeClip(job, range, size, request)
  return { ...encoded, durationSeconds, range, size }
}

/**
 * Wait for the turn of this call among all media work of the process and cut
 * its clip, within the time a call has for one. When that runs out, the wait
 * is given up or the program that is running stopped, and the call is told
 * so: the stretch is more than this host encodes in that time, or the reads
 * ahead of it took too long.
 * @param job - the programs, guards and refusal wording of this call.
 * @param request - the validated arguments and the deployment's bounds.
 * @param time - the time the call has for its clip.
 * @returns the clip and what it holds.
 */
export async function cutClipInTime(job: MediaJob, request: ClipRequest, time: ClipTime): Promise<CutClip> {
  const timed = withDeadline(job, time.deadlineAt)
  try {
    // One piece of media work at a time in the whole process, whoever asked: what a decoder takes is up to the file.
    return await takeMediaTurn(job.medium, timed.job.exec.signal, () => cutClip(timed.job, request))
  } catch (error: unknown) {
    // The call itself was not cancelled: only the time of the clip ran out.
    if (timed.isOver() && !job.exec.signal.aborted) {
      throw new Error(
        `${watchRefusal(job.displayPath)}: its clip was not ready in the ${Math.round(time.budgetMs / 1000)} seconds a call has to cut one, `
        + 'the wait for other media work included; ask for a shorter range',
        { cause: error },
      )
    }
    throw error
  } finally {
    timed.release()
  }
}
