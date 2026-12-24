/**
 * The model-facing `read_video` tool: samples frames from a video file with the
 * host's ffmpeg and returns them as image blocks, so a model that accepts image
 * input can watch a video. Frames share the lifecycle of `read_image` images:
 * each is durably committed through the attachment service before the result
 * is recorded.
 *
 * This module owns the tool: its arguments, the gates that run before any
 * process, and the envelope. `video-programs.ts` asks ffprobe and ffmpeg for
 * what a read needs, `media-programs.ts` runs and bounds them, and
 * `video-frames.ts` decides which frame answers for an instant.
 *
 * Timestamps travel as one numbered list ahead of the images instead of a label
 * before each image: chat-completions routes deliver a tool result's text first
 * and its images together afterwards, so only the order ties one to the other.
 * @module @neo/tool-fs/src/read-video
 */

import { basename, extname } from 'node:path'
import type { Context } from '@neo/cordis'
import type { AttachmentStore, ImageAttachmentRef } from '@neo/attachment'
import { createUserMessage } from '@neo/llm'
import type { ContentBlock } from '@neo/llm'
import { defineTool } from '@neo/tools'
import type { GenericCallView } from '@neo/tools'
import type {} from '@neo/fs'
import { assertImageCapableRoute, imageRefFromValue } from './read-image.ts'
import type { ImageReadValue } from './read-image.ts'
import { resolveRegularReadTarget } from './read-target.ts'
import { formatSeconds, frameTimes } from './video-frames.ts'
import type { FrameSample, FrameSpan, ReadCaution, VideoFacts } from './video-frames.ts'
import { openMediaJob, takeMediaTurn } from './media-programs.ts'
import type { MediaJob } from './media-programs.ts'
import { grabFrame, probeVideo, sampleFrames, videoLength } from './video-programs.ts'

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

/** Frame width in pixels when the call names none: wide enough to read ordinary on-screen text. */
export const VIDEO_DEFAULT_WIDTH = 896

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

/** Cooperative tool-call budget (ms): a probe, one pass over the frame timestamps, and one short decode per frame. */
export const VIDEO_TIMEOUT_MS = 120_000

/** The canonical outcome declared by the `read_video` output schema. */
export interface VideoReadValue {
  path: string
  video: VideoFacts
  frames: (FrameSpan & { image: ImageReadValue['image'] })[]
  /** Set when the file was not read cleanly, so that it may be incomplete. */
  caution?: ReadCaution
}

/** What the deployment fixes for the tool. */
export interface ReadVideoOptions {
  /** True when `read_audio` is registered beside this tool, so that a video's sound has somewhere to go. */
  canTranscribe: boolean
}

/** Validated `read_video` arguments after defaulting. */
interface VideoRequest {
  demuxer: string
  start: number
  end: number | undefined
  frames: number
  width: number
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
 * Format a video read as the model-facing envelope ahead of its frames.
 * @param displayPath - the backend-resolved path rendered in the envelope's `<path>` element.
 * @param video - the probed facts to summarize.
 * @param frames - when each frame that follows was on screen, in ascending order; at least one.
 * @param caution - what is known about a file that was not read cleanly, if it was not.
 * @param canTranscribe - true when `read_audio` can be called for the sound.
 * @returns the model-facing envelope; the frames follow as image blocks in the listed order.
 */
export function formatVideoReadOutput(
  displayPath: string, video: VideoFacts, frames: readonly FrameSpan[], caution?: ReadCaution, canTranscribe = false,
): string {
  const rate = video.frameRate === undefined ? '' : `, ${video.frameRate} fps`
  const audio = video.hasAudio ? `with an audio track (not included${canTranscribe ? '; read_audio transcribes it' : ''})` : 'no audio track'
  const warning = caution === undefined
    ? ''
    : `\nWarning: the file was not read cleanly (${caution.complaint}); it may be incomplete. Its last readable frame is at ${formatSeconds(caution.lastFrameSeconds)}, `
      + 'and whatever is listed past that time is that frame again, not what the video held then.'
  const following = frames.length === 1 ? '1 frame follows as an image:' : `${frames.length} frames follow as images, in this order:`
  const listed = frames.map((frame, index) => {
    const held = frame.untilSeconds === undefined ? '' : ` to ${formatSeconds(frame.untilSeconds)} (unchanged)`
    return `${index + 1}. ${formatSeconds(frame.atSeconds)}${held}`
  })
  return `<path>${displayPath}</path>
<type>video</type>
<content>
${video.codec} video, ${video.width}x${video.height} px${rate}, ${formatSeconds(video.durationSeconds)}, ${audio}${warning}
${following}
${listed.join('\n')}
</content>`
}

/**
 * Project one canonical video read into its model-facing envelope and frames.
 * @param value - the canonical video-read outcome.
 * @param canTranscribe - true when `read_audio` can be called for the sound.
 * @returns the content blocks used by native and nested dispatches.
 */
function videoReadContent(value: VideoReadValue, canTranscribe: boolean): ContentBlock[] {
  return [
    { type: 'text', text: formatVideoReadOutput(value.path, value.video, value.frames, value.caution, canTranscribe) },
    ...value.frames.map((frame): ContentBlock => ({ type: 'image', attachment: imageRefFromValue(frame.image) })),
  ]
}

/** The `read_video` arguments as the tool runtime hands them over. */
interface VideoArgs {
  file_path: string
  start?: number
  end?: number
  frames?: number
  width?: number
}

/**
 * Validate the value constraints the schema DSL does not express, before any I/O.
 * The tool runtime has already refused non-finite numbers and non-integer `frames`/`width`.
 * @param args - the arguments of the call.
 * @param maxImages - how many images the deployment accepts in one message; a call returns no more frames.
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
  const mostFrames = Math.min(VIDEO_MAX_FRAMES, maxImages)
  const frames = args.frames ?? Math.min(VIDEO_DEFAULT_FRAMES, mostFrames)
  if (frames < 1 || frames > mostFrames) {
    const why = mostFrames < VIDEO_MAX_FRAMES ? ' (the most images this deployment accepts in one message)' : ''
    throw new Error(`frames must be an integer between 1 and ${mostFrames}${why}`)
  }
  const width = args.width ?? VIDEO_DEFAULT_WIDTH
  if (width < VIDEO_MIN_WIDTH || width > VIDEO_MAX_WIDTH) {
    throw new Error(`width must be an integer between ${VIDEO_MIN_WIDTH} and ${VIDEO_MAX_WIDTH}`)
  }
  return { demuxer, start, end: args.end, frames, width }
}

/**
 * Decode each sampled frame and commit it as an image, within what the
 * deployment accepts for one image and for one message.
 * @param job - the programs, guards and refusal wording of this call.
 * @param samples - the frames to decode, in ascending order.
 * @param width - the widest a frame may be.
 * @param attachments - where the frames are stored, and the limits they must fit.
 * @returns the stored frames, in order; a frame the decoder gives no picture for is left out.
 */
async function storeFrames(job: MediaJob, samples: readonly FrameSample[], width: number, attachments: AttachmentStore): Promise<VideoReadValue['frames']> {
  const { maxImageBytes, maxMessageImageBytes } = attachments.imageLimits
  const frames: VideoReadValue['frames'] = []
  let messageBytes = 0
  for (const sample of samples) {
    const data = await grabFrame(job, sample, width, maxImageBytes)
    if (data.byteLength === 0) continue
    messageBytes += data.byteLength
    if (messageBytes > maxMessageImageBytes) {
      throw new Error(`${job.refusal}: its frames exceed the ${maxMessageImageBytes} bytes of images this deployment accepts in one message; ask for fewer frames or a smaller width`)
    }
    // Persist before returning: every image block must reference a durably committed object.
    const ref: ImageAttachmentRef = await attachments.saveImage({
      data,
      mediaType: 'image/jpeg',
      name: `${basename(job.displayPath)} at ${formatSeconds(sample.atSeconds)}.jpg`,
    })
    frames.push({
      atSeconds: sample.atSeconds,
      ...sample.untilSeconds === undefined ? {} : { untilSeconds: sample.untilSeconds },
      image: {
        attachmentId: ref.attachmentId,
        mediaType: ref.mediaType,
        bytes: ref.bytes,
        width: ref.width,
        height: ref.height,
        ...ref.name === undefined ? {} : { name: ref.name },
      },
    })
  }
  return frames
}

/**
 * Everything a read does with the media programs: probe the file, sample the
 * range, and decode and store the frames.
 * @param job - the programs, guards and refusal wording of this call.
 * @param request - the validated arguments.
 * @param attachments - where the frames are stored, and the limits they must fit.
 * @returns the facts, the stored frames and, for a file not read cleanly, the caution.
 */
async function readFrames(job: MediaJob, request: VideoRequest, attachments: AttachmentStore): Promise<Omit<VideoReadValue, 'path'>> {
  const probe = await probeVideo(job)
  const video: VideoFacts = { durationSeconds: await videoLength(job, probe), ...probe.stream }
  if (request.start >= video.durationSeconds) {
    throw new Error(`${job.refusal}: start (${formatSeconds(request.start)}) is at or past its end (${formatSeconds(video.durationSeconds)})`)
  }
  const end = Math.min(request.end ?? video.durationSeconds, video.durationSeconds)
  const { samples, caution } = await sampleFrames(job, probe.startSeconds, frameTimes(request.start, end, request.frames))
  const frames = await storeFrames(job, samples, request.width, attachments)
  if (frames.length === 0) {
    throw new Error(`${job.refusal}: no frame could be decoded between ${formatSeconds(request.start)} and ${formatSeconds(end)}`)
  }
  return { video, frames, ...caution === undefined ? {} : { caution } }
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
  const { canTranscribe } = options
  ctx.tools.register(defineTool({
    name: 'read_video',
    description: `Watch an MP4/M4V/MOV/MKV/WebM/AVI file: returns frames sampled evenly across it, or across a time range, as images, with a numbered list of their timestamps, plus its duration and size. Audio is not included${canTranscribe ? '; read_audio transcribes it' : ''}. Start with the whole video, then narrow the range to look closer. Requires the current model to accept image input and ffmpeg on the host.`,
    parameters: {
      file_path: { type: 'string', required: true, description: 'Path to the video file, resolved by the filesystem backend.' },
      start: { type: 'number', description: 'Start of the range to sample, in seconds. Defaults to 0.' },
      end: { type: 'number', description: 'End of the range to sample, in seconds. Defaults to the end of the video. Equal to start for the single frame at that instant.' },
      frames: { type: 'integer', description: `How many frames to return, 1 to ${VIDEO_MAX_FRAMES}. Defaults to ${VIDEO_DEFAULT_FRAMES}.` },
      width: {
        type: 'integer',
        description: `Frame width in pixels, ${VIDEO_MIN_WIDTH} to ${VIDEO_MAX_WIDTH}; frames are never enlarged. Defaults to ${VIDEO_DEFAULT_WIDTH}. Small on-screen text needs more; the context cost of a frame grows with its area.`,
      },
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
              properties: {
                atSeconds: { type: 'number', required: true },
                untilSeconds: { type: 'number' },
                image: {
                  type: 'object',
                  additionalProperties: false,
                  required: true,
                  properties: {
                    attachmentId: { type: 'string', required: true },
                    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
                    bytes: { type: 'integer', required: true },
                    width: { type: 'integer', required: true },
                    height: { type: 'integer', required: true },
                    name: { type: 'string' },
                  },
                },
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
        },
      },
      render: (_args, value) => videoReadContent(value, canTranscribe),
    },
    timeoutMs: VIDEO_TIMEOUT_MS,
    // Not declared concurrency-safe: sibling calls would only wait for each other inside `takeMediaTurn`.
    async execute(args, exec) {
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
      // One read at a time in the whole process, whoever asked: what a decoder takes is up to the file.
      const read = await takeMediaTurn('video', exec.signal, () => readFrames(job, request, attachments))
      const value: VideoReadValue = { path: target.displayPath, ...read }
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
