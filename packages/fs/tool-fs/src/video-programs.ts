/**
 * The three things `read_video` asks of the host's ffprobe and ffmpeg over one
 * file: its facts, the timestamp of every frame, and one frame as a JPEG.
 * `media-programs.ts` finds the programs, bounds them and runs them.
 * @module @neo/tool-fs/src/video-programs
 */

import { runMediaProgram, statedLength, unreadableError } from './media-programs.ts'
import type { MediaJob } from './media-programs.ts'
import { createFrameIndex, createTimestampReader, formatSeconds, parseVideoProbe } from './video-frames.ts'
import type { FrameSample, ReadCaution, VideoProbe } from './video-frames.ts'

/** How long the last frame counts as on screen when the file states neither a duration nor a frame rate. */
const UNRATED_FRAME_SECONDS = 0.001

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
    '-show_entries', 'format=duration,start_time:stream=codec_type,codec_name,width,height,avg_frame_rate,duration:stream_side_data=rotation',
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
 * How long the video runs, in seconds from the container's start.
 * @param job - the programs, guards and refusal wording of this call.
 * @param probe - what the probe established.
 * @returns the stated duration, or the one its frames show when the file states none.
 */
export async function videoLength(job: MediaJob, probe: VideoProbe): Promise<number> {
  const stated = statedLength(job, probe)
  if (stated !== undefined) return stated
  // A file written to a pipe, as a browser's recorder writes it, states no duration: its frames show how far it goes.
  let last = Number.NEGATIVE_INFINITY
  await listFrameTimes(job, probe.startSeconds, (frameSeconds) => {
    if (frameSeconds > last) last = frameSeconds
  })
  // The last frame stays on screen for one frame interval, or for an instant when the file states no rate either.
  const measured = last + (probe.stream.frameRate === undefined ? UNRATED_FRAME_SECONDS : 1 / probe.stream.frameRate)
  if (!(measured > 0)) throw new Error(`${job.refusal}: its duration could not be determined`)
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
 * Decode one frame as a JPEG no wider than `width`.
 * @param job - the programs, guards and refusal wording of this call.
 * @param sample - the frame to decode, by its own timestamp.
 * @param width - the widest the JPEG may be; a narrower video is not enlarged.
 * @param maxBytes - the most bytes one image may have; a larger frame is refused.
 * @returns the JPEG bytes; empty when the decoder produced no picture at that timestamp.
 */
export async function grabFrame(job: MediaJob, sample: FrameSample, width: number, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let size = 0
  // Seeking to a frame's own timestamp decodes up to that frame and returns it. One thread each for the filter and the encoder.
  const grab = await runMediaProgram(job, job.ffmpeg, [
    '-nostdin', '-filter_threads', '1', ...job.guards, '-ss', Math.max(0, sample.frameSeconds).toFixed(6), '-i', job.input,
    '-map', '0:v:0', '-an', '-sn', '-dn', '-frames:v', '1',
    '-vf', `scale=w='min(${width},iw)':h=-2`,
    '-threads', '1', '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1',
  ], {
    sink: (chunk) => {
      size += chunk.byteLength
      if (size > maxBytes) return false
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
