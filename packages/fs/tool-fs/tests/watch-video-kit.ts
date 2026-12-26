/**
 * What the `watch_video` specs share: a model route that declares video input
 * and plays a scripted answer, a real session that takes the log record, and
 * the scripted subprocess service of the `read_video` specs standing in for
 * ffprobe and ffmpeg.
 */

import { Context } from '@neo/cordis'
import { CallId, LlmAdapter, LlmRuntime, ReasoningEffortId } from '@neo/llm'
import type { FinishReason, GenerateOptions, LlmModelInfo, LlmModelReasoningInfo, LlmResolvedModelInfo, StreamChunk, TokenUsage } from '@neo/llm'
import SessionStore, { SessionId } from '@neo/session'
import type { SessionEvent } from '@neo/session'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime from '@neo/tools'
import LocalFileSystem from '@neo/fs-local'
import LocalAttachmentStore from '@neo/attachment-local'
import type { SubprocessSpawnSpec } from '@neo/subprocess'
import * as ToolFs from '@neo/tool-fs'
import type { VideoWatchAnswerEventData, VideoWatchRequestEventData, WatchAgent } from '../src/video-watch-request.ts'
import { clipWith, FakeSubprocess, homeDir, PROBE_JSON, programOf, STEADY, testToolSignal, workDir } from './read-video-kit.ts'
import type { ScriptedRun } from './read-video-kit.ts'

/** What the scripted ffmpeg writes for a clip: the opening of a Matroska file, the opening of a group of pictures, and a few bytes more. */
export const CLIP = Buffer.from([0x1A, 0x45, 0xDF, 0xA3, 0x01, 0x00, 0x1F, 0x43, 0xB6, 0x75, 0xFF, 0x80, 0x07, 0x42])

export const WATCH_ABORTED = 'watch_video was aborted before completion (tool timeout or caller cancellation)'

/** A deployment that turned the tool on: twenty seconds a call, everything else as it defaults. */
export const WATCH_ON = { videoWatchMaxSeconds: 20 } satisfies ToolFs.Config

/** What the scripted route reports a request cost. */
export const USAGE: TokenUsage = { inputTokens: 1620, outputTokens: 48, reasoningTokens: 30 }

const EFFORTS: LlmModelReasoningInfo['efforts'] = [
  { id: ReasoningEffortId('low'), name: 'Low' },
  { id: ReasoningEffortId('medium'), name: 'Medium' },
  { id: ReasoningEffortId('high'), name: 'High' },
]

/** The models of the scripted route: which declare video, and what choice of reasoning effort each offers. */
const MODELS: readonly (LlmModelInfo & { reasoning?: LlmModelReasoningInfo })[] = [
  { provider: 'visual', id: 'watch-model', name: 'Watch', inputModalities: ['text', 'image', 'video'], reasoning: { efforts: EFFORTS } },
  {
    provider: 'visual',
    id: 'settled-model',
    name: 'Settled',
    inputModalities: ['text', 'image', 'video'],
    reasoning: { efforts: EFFORTS, defaultEffort: ReasoningEffortId('medium') },
  },
  { provider: 'visual', id: 'plain-model', name: 'Plain', inputModalities: ['text', 'video'] },
  { provider: 'visual', id: 'frames-model', name: 'Frames', inputModalities: ['text', 'image'] },
  { provider: 'visual', id: 'unknown-model', name: 'Unknown' },
]

/** A whole response: one text block, what it cost, and how it ended. */
export function answer(text: string, reason: FinishReason = { kind: 'stop' }): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: USAGE },
    { type: 'finish', reason },
  ]
}

/** A response that is reasoning alone, ended as told. */
export function reasoningOnly(reason: FinishReason): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'The needle starts at twelve' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'The needle starts at twelve' } },
    { type: 'finish', reason },
  ]
}

/**
 * The scripted route. `play` is what the next request gets: chunks, or a
 * stream of its own for a request that hangs or goes on after it was told to
 * stop. Every request is recorded as it arrives.
 */
export class WatchAdapter extends LlmAdapter {
  requests: GenerateOptions[] = []
  /** Runs as a request arrives, before anything is played. */
  onDispatch: (options: GenerateOptions) => void = () => undefined
  play: (options: GenerateOptions) => StreamChunk[] | AsyncIterable<StreamChunk> = () => answer('The needle turns clockwise, a full turn by 12 s.')

  override listModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(MODELS)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const known = MODELS.find(candidate => candidate.id === model)
    return Promise.resolve({
      provider,
      id: model,
      name: known?.name ?? model,
      ...known?.inputModalities === undefined ? {} : { inputModalities: [...known.inputModalities] },
      ...known?.reasoning === undefined ? {} : { reasoning: known.reasoning },
    })
  }

  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.onDispatch(options)
    this.requests.push(options)
    yield * this.play(options)
  }
}

/** A request that sends nothing and ends, with an error, once its signal is aborted: what a real route does. */
export async function* hangs(options: GenerateOptions): AsyncGenerator<StreamChunk> {
  await new Promise<never>((_resolve, reject) => {
    options.signal?.addEventListener('abort', () => { reject(new Error('the request was aborted')) }, { once: true })
  })
  yield { type: 'finish', reason: { kind: 'stop' } }
}

/** True when the spec is the ffmpeg run that cuts a clip. */
export function isClipCut(spec: SubprocessSpawnSpec): boolean {
  return programOf(spec) === '/usr/bin/ffmpeg' && spec.argv.includes('libx264')
}

/** What the scripted host does with one program it is asked to run. */
type Scripted = (spec: SubprocessSpawnSpec) => ScriptedRun

/** A handler for a healthy video whose clip is cut as scripted: one minute of 640x360, or what `probe` says of it. */
export function cuts(run: ScriptedRun | Scripted = { stdout: [CLIP] }, probe = PROBE_JSON): Scripted {
  const healthy = clipWith(STEADY, 0, probe)
  return (spec) => {
    if (!isClipCut(spec)) return healthy(spec)
    return typeof run === 'function' ? run(spec) : run
  }
}

/** What ffprobe says of a 640x360 video that states `duration` seconds. */
export function probeOf(duration: string): string {
  return JSON.stringify({
    programs: [],
    streams: [{ codec_name: 'h264', codec_type: 'video', width: 640, height: 360, avg_frame_rate: '25/1', duration }],
    format: { start_time: '0.000000', duration },
  })
}

interface WatchSetupOptions {
  attachments?: boolean
  subprocess?: boolean
  llm?: boolean
  /** The most bytes the attachment store takes for one file. */
  maxFileBytes?: number
  /** The config of the tool suite; without one the tool is on with its defaults. */
  toolFs?: ToolFs.Config
}

/** The real filesystem, attachment store, session store and tool registry around a scripted host and a scripted route. */
export async function setupWatch(options: WatchSetupOptions = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, { mode: 'native' })
  await ctx.plugin(SessionStore)
  await ctx.plugin(LocalFileSystem, { cwd: workDir() })
  if (options.attachments !== false) {
    const limit = options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }
    await ctx.plugin(LocalAttachmentStore, { neoHome: homeDir(), ...limit })
  }
  if (options.subprocess !== false) await ctx.plugin(FakeSubprocess)
  const adapter = new WatchAdapter()
  if (options.llm !== false) {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['visual'], adapter)
  }
  await ctx.plugin(ToolFs, options.toolFs ?? WATCH_ON)
  const subprocess = (options.subprocess === false ? undefined : ctx.subprocess) as FakeSubprocess
  if (options.subprocess !== false) subprocess.handler = cuts()
  return { ctx, subprocess, adapter }
}

/**
 * What the tool reads of the agent a call runs for: the route its options name, and its session. The session is
 * a real one, in the workspace of the running test.
 */
export type Watcher = Pick<WatchAgent, 'options' | 'session'>

let sessionCounter = 0

/** A calling agent whose session has routed no request yet, so its options name the route; `null` for an agent that names none. */
export function watcherOn(ctx: Context, model: string | null = 'watch-model'): Watcher {
  const session = ctx.sessions.create(SessionId(`watch-session-${++sessionCounter}`), { meta: { cwd: workDir() } })
  return { options: model === null ? {} : { provider: 'visual', model }, session } satisfies Watcher
}

/**
 * A calling agent whose session has routed a request on `model`, which then names the route whatever its options
 * say. The session holds the header an agent loop logs with its first request.
 */
export function routedWatcher(ctx: Context, model: string): Watcher {
  const { session } = watcherOn(ctx, null)
  session.append('request/header', { header: { config: { provider: 'visual', model } }, reason: 'initial' })
  return { options: { provider: 'elsewhere', model: 'other-model' }, session } satisfies Watcher
}

let callCounter = 0

export function watchVideo(ctx: Context, args: unknown, agent?: Watcher, signal: AbortSignal = testToolSignal, callId = `watch-call-${++callCounter}`) {
  return ctx.tools.execute({
    signal,
    callId: CallId(callId),
    name: 'watch_video',
    arguments: args,
    // The one cast of the kit: the tool reads the two members a `Watcher` has, and the type of a call asks for the whole agent.
    agent: (agent ?? watcherOn(ctx)) as WatchAgent,
  })
}

/** The log records of the requests a session's calls made, in order. */
export function watchRecords(agent: Watcher): VideoWatchRequestEventData[] {
  return agent.session.events
    .filter((event): event is SessionEvent<'video-watch/request'> => event.type === 'video-watch/request')
    .map(event => event.data)
}

/** The log records of the requests of a session that were answered, in order. */
export function watchAnswers(agent: Watcher): VideoWatchAnswerEventData[] {
  return agent.session.events
    .filter((event): event is SessionEvent<'video-watch/answer'> => event.type === 'video-watch/answer')
    .map(event => event.data)
}

/** The types of the events a session holds, in order. */
export function eventTypes(agent: Watcher): string[] {
  return agent.session.events.map(event => event.type)
}
