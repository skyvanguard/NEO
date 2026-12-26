/**
 * Model-facing read, read_image, read_video, watch_video, read_audio, write, and edit tools over `ctx.fs`. This package owns schemas,
 * validation, read windows, formatting, and observation events, never a concrete provider. An optional
 * event policy supplies mutation guards; without one the tools use unconditional provider calls.
 * @module @neo/tool-fs
 */

import { isAbsolute, parse, resolve } from 'node:path'
import type { Context } from '@neo/cordis'
import z from '@neo/schemastery'
import type {} from '@neo/user-approval'
import { applyReadTool, READ_LIMIT, STREAM_MIN_SIZE } from './read.ts'
import { applyWriteTool } from './write.ts'
import { applyEditTool } from './edit.ts'
import { applyListDirTool } from './list-dir.ts'
import { applyReadImageTool } from './read-image.ts'
import { applyReadVideoTool, VIDEO_DEFAULT_CUT_SEARCH_SECONDS, VIDEO_MAX_CUT_SEARCH_SECONDS } from './read-video.ts'
import { applyReadAudioTool, AUDIO_DEFAULT_MAX_SECONDS, AUDIO_DEFAULT_THREADS, AUDIO_MAX_SECONDS } from './read-audio.ts'
import type { SpeechOptions } from './audio-speech.ts'
import { applyAttachFileTool } from './attach-file.ts'
import {
  applyWatchVideoTool, VIDEO_WATCH_DEFAULT_FPS, VIDEO_WATCH_DEFAULT_HEIGHT, VIDEO_WATCH_DEFAULT_MAX_BYTES, VIDEO_WATCH_DEFAULT_MAX_TOKENS,
  VIDEO_WATCH_DEFAULT_REQUEST_SECONDS, VIDEO_WATCH_MAX_BYTES, VIDEO_WATCH_MAX_FPS, VIDEO_WATCH_MAX_HEIGHT, VIDEO_WATCH_MAX_REQUEST_SECONDS,
  VIDEO_WATCH_MAX_SECONDS, VIDEO_WATCH_MAX_TOKENS, VIDEO_WATCH_MIN_HEIGHT,
} from './watch-video.ts'
import type { WatchVideoOptions } from './watch-video.ts'
// The two records `watch_video` adds to the session log, and with them the event types the session knows them by.
export type { VideoWatchAnswerEventData, VideoWatchRequestEventData } from './video-watch-request.ts'
import { READ_MAX_BYTES, READ_MAX_LINE_LENGTH } from './read-render.ts'
import { FsSandboxController } from './sandbox.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'tool-fs'

/** Services required by the filesystem tool suite. */
export const inject = ['tools', 'fs', 'systemPrompt']

/** Plugin config (all optional — `Config` supplies the defaults). */
export interface Config {
  /** Default and maximum number of lines returned by one `read` call. */
  readLimit?: number
  /** Maximum characters returned for a single line before truncation. */
  readMaxLineLength?: number
  /** Maximum bytes returned for the selected lines of one `read` call. */
  readMaxBytes?: number
  /** Files at or above this size stream instead of loading whole into memory. */
  readStreamMinSize?: number
  /**
   * Directory of the speech recognizer model on the host: `tokens.txt` and the `encoder`, `decoder` and `joiner`
   * `.int8.onnx` files of a NeMo transducer. `read_audio` is registered only when this and `speechVadModel` are set.
   */
  speechModel?: string
  /** Path of the voice-activity model on the host. */
  speechVadModel?: string
  /** The recognizer, `sherpa-onnx-vad-with-offline-asr`: a name on the host's `PATH` or an absolute path. */
  speechProgram?: string
  /** Threads the recognizer may use. */
  speechThreads?: number
  /** Most seconds of sound one `read_audio` call transcribes. */
  speechMaxSeconds?: number
  /**
   * Seconds of video one `read_video` call may decode at a small size to find where the picture changes, stated
   * for 1280x720 at 30 frames a second: a larger or faster video is searched for proportionally less. 0 turns the
   * search off, and every frame is then placed evenly; 3600 is the most.
   */
  videoCutSearchSeconds?: number
  /**
   * Most seconds of video one `watch_video` call has watched as a clip. 0, the default, leaves the tool
   * unregistered; 600 is the most.
   */
  videoWatchMaxSeconds?: number
  /**
   * Height in pixels of the clip `watch_video` cuts of a video that is wider than tall, 144 to 720. It bounds the
   * shorter side of a clip, and the longer side is at most 16/9 of it: for an upright video it is the width, so
   * that the clip costs what the same video on its side does. An odd value is taken as the even one below it, and
   * a video that fits is not enlarged.
   */
  videoWatchHeight?: number
  /** Frames a second of that clip, 1 to 8. */
  videoWatchFps?: number
  /**
   * Most bytes that clip may have, 268435456 at the most. A stretch that encodes to more is refused, and the call
   * is told to ask for a shorter one. The limit a model route sets for the file it sends is applied by its adapter.
   */
  videoWatchMaxBytes?: number
  /** Most output tokens of the request `watch_video` asks the model about a clip with, 1000000 at the most. */
  videoWatchMaxTokens?: number
  /**
   * Reasoning effort of that request: one of those the model of the conversation offers. Empty, the default,
   * leaves the model its own.
   */
  videoWatchReasoningEffort?: string
  /** Most seconds that request may take, 3600 at the most. */
  videoWatchRequestSeconds?: number
}

export const Config: z<Config> = z.object({
  readLimit: z.number().default(READ_LIMIT),
  readMaxLineLength: z.number().default(READ_MAX_LINE_LENGTH),
  readMaxBytes: z.number().default(READ_MAX_BYTES),
  readStreamMinSize: z.number().default(STREAM_MIN_SIZE),
  speechModel: z.string(),
  speechVadModel: z.string(),
  speechProgram: z.string().default('sherpa-onnx-vad-with-offline-asr'),
  speechThreads: z.number().default(AUDIO_DEFAULT_THREADS),
  speechMaxSeconds: z.number().default(AUDIO_DEFAULT_MAX_SECONDS),
  videoCutSearchSeconds: z.number().default(VIDEO_DEFAULT_CUT_SEARCH_SECONDS),
  videoWatchMaxSeconds: z.number().default(0),
  videoWatchHeight: z.number().default(VIDEO_WATCH_DEFAULT_HEIGHT),
  videoWatchFps: z.number().default(VIDEO_WATCH_DEFAULT_FPS),
  videoWatchMaxBytes: z.number().default(VIDEO_WATCH_DEFAULT_MAX_BYTES),
  videoWatchMaxTokens: z.number().default(VIDEO_WATCH_DEFAULT_MAX_TOKENS),
  videoWatchReasoningEffort: z.string().default(''),
  videoWatchRequestSeconds: z.number().default(VIDEO_WATCH_DEFAULT_REQUEST_SECONDS),
})

/** The shape after schemastery applied the defaults; the two model paths have none. */
type ResolvedConfig = Required<Omit<Config, 'speechModel' | 'speechVadModel'>> & Pick<Config, 'speechModel' | 'speechVadModel'>

/** Every read cap counts lines/chars/bytes — a positive integer, or windowing arithmetic misbehaves silently. */
function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`tool-fs: ${name} must be a positive integer`)
  }
}

/**
 * What the tools that transcribe are given, for a deployment that configured speech recognition.
 * @param config - the resolved plugin config.
 * @returns the recognizer and the bound of one call; undefined when the deployment names no model.
 */
function speechOptions(config: ResolvedConfig): SpeechOptions | undefined {
  const { speechModel, speechVadModel, speechProgram } = config
  if (speechModel === undefined && speechVadModel === undefined) return undefined
  // A recognizer without its voice detector, or the reverse, transcribes nothing: say so when the plugin loads.
  if (speechModel === undefined || speechVadModel === undefined) {
    throw new Error('tool-fs: speechModel and speechVadModel must be set together')
  }
  for (const [field, value] of Object.entries({ speechModel, speechVadModel, speechProgram })) {
    if (value.trim().length === 0) throw new Error(`tool-fs: ${field} must be a non-empty string`)
  }
  // The recognizer runs in the session's workspace: a relative path would name a model the workspace supplies.
  // On Windows that includes a path without its drive, which is read against the drive of the workspace.
  for (const [field, value] of Object.entries({ speechModel, speechVadModel })) {
    const { root } = parse(value)
    if (!isAbsolute(value) || resolve(root) !== root) throw new Error(`tool-fs: ${field} must be an absolute path`)
  }
  assertPositiveInteger('speechThreads', config.speechThreads)
  assertPositiveInteger('speechMaxSeconds', config.speechMaxSeconds)
  if (config.speechMaxSeconds > AUDIO_MAX_SECONDS) {
    throw new Error(`tool-fs: speechMaxSeconds must be at most ${AUDIO_MAX_SECONDS}`)
  }
  return {
    transcriber: { program: speechProgram, model: speechModel, vadModel: speechVadModel, threads: config.speechThreads },
    maxSeconds: config.speechMaxSeconds,
  }
}

/**
 * How long a range `read_video` searches for picture changes, once checked.
 * @param config - the resolved plugin config.
 * @returns the seconds the deployment set.
 */
function cutSearchOption(config: ResolvedConfig): number {
  // Zero is a setting of its own: a deployment that places every frame evenly.
  if (!Number.isInteger(config.videoCutSearchSeconds) || config.videoCutSearchSeconds < 0) {
    throw new Error('tool-fs: videoCutSearchSeconds must be a non-negative integer')
  }
  if (config.videoCutSearchSeconds > VIDEO_MAX_CUT_SEARCH_SECONDS) {
    throw new Error(`tool-fs: videoCutSearchSeconds must be at most ${VIDEO_MAX_CUT_SEARCH_SECONDS}`)
  }
  return config.videoCutSearchSeconds
}

/** An integer setting that has a least and a greatest value: outside them the plugin does not load. */
function assertIntegerBetween(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`tool-fs: ${name} must be an integer between ${min} and ${max}`)
  }
}

/**
 * What `watch_video` is given, for a deployment that turned it on.
 * @param config - the resolved plugin config.
 * @returns the bounds of one call; undefined when the deployment leaves the tool off.
 */
function watchOptions(config: ResolvedConfig): WatchVideoOptions | undefined {
  // Zero is a setting of its own: a deployment without the tool.
  if (!Number.isInteger(config.videoWatchMaxSeconds) || config.videoWatchMaxSeconds < 0) {
    throw new Error('tool-fs: videoWatchMaxSeconds must be a non-negative integer')
  }
  if (config.videoWatchMaxSeconds > VIDEO_WATCH_MAX_SECONDS) {
    throw new Error(`tool-fs: videoWatchMaxSeconds must be at most ${VIDEO_WATCH_MAX_SECONDS}`)
  }
  // Without the tool there is no clip and no request, so nothing about them is checked.
  if (config.videoWatchMaxSeconds === 0) return undefined
  assertIntegerBetween('videoWatchHeight', config.videoWatchHeight, VIDEO_WATCH_MIN_HEIGHT, VIDEO_WATCH_MAX_HEIGHT)
  assertIntegerBetween('videoWatchFps', config.videoWatchFps, 1, VIDEO_WATCH_MAX_FPS)
  assertIntegerBetween('videoWatchMaxBytes', config.videoWatchMaxBytes, 1, VIDEO_WATCH_MAX_BYTES)
  assertIntegerBetween('videoWatchMaxTokens', config.videoWatchMaxTokens, 1, VIDEO_WATCH_MAX_TOKENS)
  assertIntegerBetween('videoWatchRequestSeconds', config.videoWatchRequestSeconds, 1, VIDEO_WATCH_MAX_REQUEST_SECONDS)
  return {
    maxSeconds: config.videoWatchMaxSeconds,
    height: config.videoWatchHeight,
    fps: config.videoWatchFps,
    maxBytes: config.videoWatchMaxBytes,
    maxTokens: config.videoWatchMaxTokens,
    ...config.videoWatchReasoningEffort === '' ? {} : { reasoningEffort: config.videoWatchReasoningEffort },
    requestSeconds: config.videoWatchRequestSeconds,
  }
}

/**
 * Register the full `read`/`write`/`edit` filesystem tool suite, plus `read_image` while `attachments` is mounted,
 * `read_video` while `attachments` and `subprocess` both are, `watch_video` while those two and `llm` are and the
 * deployment set how long a stretch one call watches, and `read_audio` while `subprocess` is and the deployment
 * configured speech recognition.
 */
export function apply(ctx: Context, config: Config): void {
  // schemastery (Config) has already filled every defaulted field.
  const resolved = config as ResolvedConfig
  assertPositiveInteger('readLimit', resolved.readLimit)
  assertPositiveInteger('readMaxLineLength', resolved.readMaxLineLength)
  assertPositiveInteger('readMaxBytes', resolved.readMaxBytes)
  assertPositiveInteger('readStreamMinSize', resolved.readStreamMinSize)
  const cutSearchSeconds = cutSearchOption(resolved)
  const speech = speechOptions(resolved)
  const watch = watchOptions(resolved)
  applyReadTool(ctx, {
    limit: resolved.readLimit,
    maxLineLength: resolved.readMaxLineLength,
    maxBytes: resolved.readMaxBytes,
    streamMinSize: resolved.readStreamMinSize,
  })
  // read_image is composition-conditional: without a mounted attachment store
  // the deployment cannot durably commit image bytes, so the tool never
  // registers; the execute body keeps a defensive re-check for direct callers.
  ctx.inject(['attachments'], (imageCtx) => {
    applyReadImageTool(imageCtx)
    applyAttachFileTool(imageCtx)
  })
  // read_video needs both a durable home for its frames and a way to run
  // ffmpeg; whether ffmpeg is installed is only known when a call runs it.
  ctx.inject(['attachments', 'subprocess'], (videoCtx) => {
    applyReadVideoTool(videoCtx, { ...speech === undefined ? {} : { speech }, cutSearchSeconds })
  })
  // watch_video cuts a clip, stores it and asks the model about it; a deployment turns it on by setting its longest stretch.
  if (watch !== undefined) {
    ctx.inject(['attachments', 'subprocess', 'llm'], (watchCtx) => {
      applyWatchVideoTool(watchCtx, watch)
    })
  }
  // read_audio returns text, so it needs no attachment store: a way to run ffmpeg and the recognizer, and a
  // deployment that says where the recognizer's models are.
  if (speech !== undefined) {
    ctx.inject(['subprocess'], (audioCtx) => {
      applyReadAudioTool(audioCtx, speech)
    })
  }
  // One escalation API shared by both mutating tools: advertisement gating,
  // per-call policy resolution, and denial-marker mapping, all keyed off whether
  // the mounted ctx.fs confines (ctx.fs.sandboxMode).
  const sandbox = new FsSandboxController(ctx)
  applyWriteTool(ctx, sandbox)
  applyEditTool(ctx, sandbox)
  applyListDirTool(ctx)
}
