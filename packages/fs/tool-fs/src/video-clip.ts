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
import { formatSeconds } from './video-frames.ts'
import { probeVideo, videoLength } from './video-programs.ts'

/** The H.264 encoder a clip is made with; an ffmpeg built without it cuts none. */
const CLIP_ENCODER = 'libx264'

/** How ffmpeg reports an encoder its build does not have. */
const MISSING_ENCODER = /Unknown encoder/

/**
 * What opens every group of pictures in a Matroska file. ffmpeg ends well, with a header and no such group, when the
 * picture of the file ends before the stretch does: that file is no clip.
 */
const MATROSKA_CLUSTER_ID = Buffer.from([0x1F, 0x43, 0xB6, 0x75])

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
  /** The tallest a clip is, in pixels; a video that is less tall is not enlarged. */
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
  /** The height of the clip's picture, in pixels. */
  height: number
}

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
 * The height a clip comes out at: the one the deployment set, or the video's
 * own when that is less, rounded down to an even number, which the encoder
 * needs.
 * @param maxHeight - the tallest a clip is, in pixels.
 * @param videoHeight - the height of the video's picture as displayed, in pixels.
 * @returns the height of the clip's picture, in pixels.
 */
export function clipHeight(maxHeight: number, videoHeight: number): number {
  return 2 * Math.trunc(Math.min(maxHeight, videoHeight) / 2)
}

/**
 * The stretch one call cuts. Without an `end` it runs to the end of the video,
 * or as far as one call goes when that comes first. An `end` past the end of
 * the video is taken as that end, and a stretch that is then still longer
 * than one call goes is refused, not shortened: the caller asked about all of
 * it, and an answer about part of it would not say so.
 * @param job - the refusal wording of this call.
 * @param request - the validated arguments and the deployment's bounds.
 * @param durationSeconds - how long the video runs.
 * @returns the stretch, to the millisecond.
 */
function clipRange(job: MediaJob, request: ClipRequest, durationSeconds: number): VideoRange {
  const { start, maxSeconds } = request
  const refusal = watchRefusal(job.displayPath)
  if (start >= durationSeconds) {
    throw new Error(`${refusal}: start (${formatSeconds(start)}) is at or past its end (${formatSeconds(durationSeconds)})`)
  }
  const end = roundSeconds(Math.min(request.end ?? start + maxSeconds, durationSeconds))
  if (roundSeconds(end - start) > maxSeconds) {
    throw new Error(
      `${refusal}: ${formatSeconds(start)} to ${formatSeconds(end)} is ${formatSeconds(end - start)} of video, and one call watches ${maxSeconds} seconds at most; `
      + 'watch it in several calls, each over a range that short',
    )
  }
  return { startSeconds: start, endSeconds: end }
}

/**
 * The filters that turn what ffmpeg decodes into the pictures of a clip. The
 * seek hands over every picture from the keyframe ahead of `start`, those
 * before `start` at negative times. The first `fps` puts them at the clip's
 * rate and, with `eof_action=pass`, keeps the last picture the file stores;
 * `tpad` holds that picture for as long as the stretch can go on, which is
 * always enough since the picture is at a time of zero or more, and `-t` ends
 * the clip. The second `fps` drops what is before second zero and starts the
 * clip with the picture on screen then. So a picture that the file stores once
 * and holds is in the clip from its first second to its last.
 * @param range - the stretch to encode.
 * @param request - the rate of the clip.
 * @returns the filter chain up to the scaling of the picture.
 */
function clipTiming(range: VideoRange, request: ClipRequest): string {
  return `fps=${request.fps}:eof_action=pass,tpad=stop_mode=clone:stop_duration=${range.endSeconds.toFixed(6)},fps=${request.fps}:start_time=0`
}

/**
 * Encode one stretch of the video as a clip, into memory. Only the first
 * video stream is taken, and it is always encoded anew: scaled down to the
 * clip's height, at the clip's frame rate, as H.264 in Matroska. A clip that
 * outgrows `maxBytes` ends the program and is refused, and so is a stretch
 * the file has no picture in.
 * @param job - the programs, guards and refusal wording of this call.
 * @param range - the stretch to encode.
 * @param request - the size, the rate and the byte bound of the clip.
 * @returns the bytes of the clip.
 */
async function encodeClip(job: MediaJob, range: VideoRange, request: ClipRequest): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let bytes = 0
  // One thread each for the filters and the encoder, as for a frame.
  const run = await runMediaProgram(job, job.ffmpeg, [
    '-nostdin', '-filter_threads', '1', ...job.guards, '-noaccurate_seek', '-ss', range.startSeconds.toFixed(6), '-i', job.input,
    '-t', (range.endSeconds - range.startSeconds).toFixed(6),
    '-map', '0:v:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1',
    // The quotes keep the comma of `min()` from ending the filter; the height is halved and doubled to come out even.
    '-vf', `${clipTiming(range, request)},scale=-2:'2*trunc(min(${request.height},ih)/2)'`,
    '-threads', '1', '-c:v', CLIP_ENCODER, '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-f', 'matroska', 'pipe:1',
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
  if (run.exitCode !== 0 || bytes === 0) {
    throw new Error(`${refusal}: no clip could be cut of ${stretch}${run.diagnostic === '' ? '' : ` (${run.diagnostic})`}`)
  }
  const clip = Buffer.concat(chunks)
  // A file can run on after its picture has ended, under a sound track that is longer: that stretch gives no picture to encode.
  if (!clip.includes(MATROSKA_CLUSTER_ID)) {
    throw new Error(
      `${refusal}: the video has no picture from ${stretch}, so there is no clip to watch; `
      + 'its picture ends before that stretch, so ask for an earlier range',
    )
  }
  return clip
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
  const data = await encodeClip(job, range, request)
  return { data, durationSeconds, range, height: clipHeight(request.height, probe.stream.height) }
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
