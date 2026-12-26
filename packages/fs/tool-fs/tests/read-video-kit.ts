/**
 * What the `read_video` specs share, and the `read_audio` specs build on: a
 * scripted subprocess service standing in for the host's programs, the real
 * local filesystem and attachment store around it, and the helpers that call a
 * tool.
 */

import { afterEach, beforeEach } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import { Context } from '@neo/cordis'
import { CodeRuntime } from '@neo/code-runtime'
import type { CodeRunRequest, CodeRunResult } from '@neo/code-runtime'
import { CallId, LlmAdapter, LlmRuntime } from '@neo/llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@neo/llm'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime from '@neo/tools'
import type { Config as ToolConfig } from '@neo/tools'
import LocalFileSystem from '@neo/fs-local'
import * as FsPolicy from '@neo/fs-observation-policy'
import LocalAttachmentStore from '@neo/attachment-local'
import { SubprocessRuntime } from '@neo/subprocess'
import type { SubprocessHandle, SubprocessOutcome, SubprocessSpawnSpec } from '@neo/subprocess'
import * as ToolFs from '@neo/tool-fs'

/** A real 16x16 JPEG, as ffmpeg's mjpeg encoder writes it. */
export const JPEG_16X16 = Buffer.from(
  '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgoKC8oLzc3Nzc3N0E8QUNDQ0FBQUFDQ0NISEhVVVVISEhDQ0hIUFBVVVxfXFdXVVdfX2RkZHh4c3OMjJGsrM//'
  + 'xABMAAEBAAAAAAAAAAAAAAAAAAAABgEBAQAAAAAAAAAAAAAAAAAABgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAQABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCLAFF/f//Z',
  'base64',
)

/** What a healthy ffprobe prints for a one-minute 640x360 clip without audio. */
export const PROBE_JSON = JSON.stringify({
  programs: [],
  streams: [{ codec_name: 'h264', codec_type: 'video', width: 640, height: 360, avg_frame_rate: '25/1', duration: '60.000000' }],
  format: { start_time: '0.000000', duration: '60.000000' },
})

/** The stream `PROBE_JSON` describes. */
export const STREAM = { width: 640, height: 360, frameRate: 25, codec: 'h264', hasAudio: false }

/** The facts a read of that clip reports. */
export const PROBED = { durationSeconds: 60, ...STREAM }

/**
 * What ffprobe lists for a clip with one frame at each of `frameSeconds`,
 * counted from the container's `startSeconds`: presentation and decode time.
 */
function listed(frameSeconds: readonly number[], startSeconds = 0): string {
  return frameSeconds.map(at => `${(startSeconds + at).toFixed(6)},${(startSeconds + at).toFixed(6)}\n`).join('')
}

/** The frame times of the one-minute clip: 25 a second. */
export const STEADY = Array.from({ length: 1500 }, (_, frame) => frame / 25)

/** A picture change the scripted search finds: the second it shows at, counted from where the search starts, and its score. */
export type ScriptedCut = readonly [atSeconds: number, score: number]

/**
 * What ffmpeg prints for the frames its scene filter lets through: two lines
 * for each, the frame with its time and then its score.
 */
export function scenes(cuts: readonly ScriptedCut[]): string {
  return cuts.map(([at, score], frame) => `frame:${frame}    pts:${Math.round(at * 15_360)}   pts_time:${at}\nlavfi.scene_score=${score.toFixed(6)}\n`).join('')
}

/** What a host with `prlimit` puts ahead of each program: a 2 GiB cap on its address space. */
export const CONFINED = ['/usr/bin/prlimit', '--as=2147483648', '--']

export const ABORTED = 'read_video was aborted before completion (tool timeout or caller cancellation)'

export const testToolSignal = new AbortController().signal

/** Exact-route fake adapter; `stream` is unreachable in these tests. */
class CatalogAdapter extends LlmAdapter {
  constructor(private readonly models: LlmModelInfo[]) {
    super()
  }

  override listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.models)
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const resolved = this.models.find(candidate => candidate.id === model)
    return Promise.resolve({
      provider,
      id: model,
      name: resolved?.name ?? model,
      ...resolved?.inputModalities === undefined ? {} : { inputModalities: [...resolved.inputModalities] },
    })
  }

  override stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('read_video tests never stream')
  }
}

/** In-process Code Mode seam fake that invokes the real registry bindings. */
export class FakeRuntime extends CodeRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fake'
  behavior: (request: CodeRunRequest) => Promise<CodeRunResult> = () => Promise.resolve({ logs: [] })

  run(request: CodeRunRequest): Promise<CodeRunResult> {
    return this.behavior(request)
  }
}

/** One scripted program run; every field has a quiet default. */
export interface ScriptedRun {
  /** Collected or piped stdout, one entry per chunk. */
  stdout?: (string | Uint8Array)[]
  stderr?: string
  /** The program wrote more to stderr than is kept: `stderr` is the end of it, and may open in the middle of a line. */
  stderrLacksStart?: boolean
  exitCode?: number | null
  /** A spawn-level failure delivered through `done`. */
  reject?: Error
  /** A spawn-level failure delivered through `done` at once, while the stdout pipe is still open. */
  rejectsEarly?: Error
  /** The process does not end until this settles, or until a while after it is terminated or its call cancelled. */
  holds?: Promise<void>
  /** Thrown synchronously by `spawn`. */
  throws?: Error
  /** Fails the stdout pipe once the chunks have been read. */
  breaksPipe?: Error
  /** Runs once the output has been produced, before the process settles. */
  beforeExit?: () => void
  /** Fails the write of the program's input, as a pipe does under a program that ended before reading all of it. */
  breaksInput?: Error
  /** The program never takes its input: the write is still waiting when the process ends. */
  stallsInput?: boolean
  /**
   * The program takes all of its input, and word that the write is done comes a moment after the process has ended,
   * as it does from a host that is asked for both.
   */
  confirmsInputLate?: boolean
}

/**
 * A scriptable subprocess service: records every spawn spec and plays the run
 * the armed `handler` returns. `missing` names programs that are not installed.
 */
export class FakeSubprocess extends SubprocessRuntime {
  spawns: SubprocessSpawnSpec[] = []
  terminated = 0
  /** How many stdout pipes were read to their end. */
  drained = 0
  /** How many programs were looked up. */
  lookups = 0
  /** The most processes that were alive at the same moment. */
  mostAlive = 0
  private alive = 0
  missing = new Set<string>()
  /** When true, handles expose no collect readers (the defensive branch). */
  dropReaders = false
  /** When true, stopping a process fails its stdout pipe at once, as a remote sandbox provider does. */
  closesPipeOnTerminate = false
  /** What each program given a pipe for its input read from it to the end, in the order they finished reading. */
  fed: Buffer[] = []
  /** When true, a program asked to take its input from a pipe is handed none. */
  dropsStdin = false
  handler: (spec: SubprocessSpawnSpec) => ScriptedRun = spec => defaultRun(spec)

  override resolveExecutable(command: string): Promise<string> {
    this.lookups += 1
    return this.missing.has(command)
      ? Promise.reject(new Error(`subprocess-local: command "${command}" was not found on PATH`))
      : Promise.resolve(`/usr/bin/${command}`)
  }

  override spawnTerminal(): Promise<never> {
    throw new Error('read_video spawns pipes, never terminals')
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    this.spawns.push(spec)
    const run = this.handler(spec)
    if (run.throws !== undefined) throw run.throws
    this.alive += 1
    this.mostAlive = Math.max(this.mostAlive, this.alive)
    const chunks = run.stdout ?? []
    const isPiped = spec.stdio.stdout === 'pipe'
    const noteDrained = (): void => { this.drained += 1 }
    // A stopped process takes a moment to die, whoever stopped it: the caller's terminate or the cancelled call.
    let die = (): void => undefined
    const dead = new Promise<void>((resolve) => { die = resolve })
    const piped = async function* (): AsyncGenerator<Buffer> {
      // The pipe of a process that failed to start stays open a while longer than its outcome takes to settle.
      if (run.rejectsEarly !== undefined) await new Promise(resolve => setTimeout(resolve, 5))
      for (const chunk of chunks) yield Buffer.from(chunk)
      if (run.breaksPipe !== undefined) throw run.breaksPipe
      // A process that is held keeps its end of the pipe open for as long as it lives.
      if (run.holds !== undefined) await Promise.race([run.holds, dead])
      noteDrained()
    }
    const stdout = isPiped ? Readable.from(piped(), { objectMode: false }) : undefined
    const taken: Buffer[] = []
    const stdin = spec.stdio.stdin !== 'pipe' || this.dropsStdin
      ? undefined
      : new Writable({
        write: (chunk: Buffer, _encoding, written) => {
          if (run.breaksInput !== undefined) written(run.breaksInput)
          else if (run.stallsInput !== true) {
            taken.push(chunk)
            written()
          }
        },
        final: (finished) => {
          this.fed.push(Buffer.concat(taken))
          // The process settles on the next turn of the timers; this is well past it.
          if (run.confirmsInputLate === true) setTimeout(finished, 30)
          else finished()
        },
      })
    const text = chunks.map(chunk => (typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))).join('')
    const reader = (value: string, lossy = false) => ({ readFrom: () => ({ text: value, nextOffset: Buffer.byteLength(value), lossy }) })
    const outcome: SubprocessOutcome = { exitCode: run.exitCode === undefined ? 0 : run.exitCode, signal: run.exitCode === null ? 'SIGKILL' : null }
    const stop = (): void => {
      if (this.closesPipeOnTerminate) stdout?.destroy(new Error('the pipe closed under a stopped process'))
      setTimeout(die, 10)
    }
    spec.signal?.addEventListener('abort', stop, { once: true })
    const settle = async (): Promise<SubprocessOutcome> => {
      try {
        if (run.rejectsEarly !== undefined) throw run.rejectsEarly
        if (run.holds !== undefined) await Promise.race([run.holds, dead])
        // A macrotask: the consumer has drained the pipe before the process settles.
        await new Promise(resolve => setTimeout(resolve, 0))
        run.beforeExit?.()
        if (run.reject !== undefined) throw run.reject
        return outcome
      } finally {
        spec.signal?.removeEventListener('abort', stop)
        this.alive -= 1
      }
    }
    return {
      pid: 4242,
      stdin,
      stdout,
      stderr: undefined,
      collected: this.dropReaders
        ? {}
        : { ...isPiped ? {} : { stdout: reader(text) }, stderr: reader(run.stderr ?? '', run.stderrLacksStart === true) },
      done: settle(),
      terminate: () => {
        this.terminated += 1
        stop()
      },
      waitForExit: () => Promise.resolve(true),
    }
  }
}

/** The program a spec runs, whether or not an address-space cap is put ahead of it. */
export function programOf(spec: SubprocessSpawnSpec): string | undefined {
  return spec.argv[0] === CONFINED[0] ? spec.argv[CONFINED.length] : spec.argv[0]
}

/** True when the spec is the ffprobe run that describes the file. */
function isProbe(spec: SubprocessSpawnSpec): boolean {
  return programOf(spec) === '/usr/bin/ffprobe' && spec.argv.includes('json')
}

/** How the envelope announces one frame. */
export const ONE_FRAME = '1 frame follows as an image, with its time in seconds in a band above the picture:'

/** How the envelope announces several frames. */
export function framesFollow(count: number): string {
  return `${count} frames follow as images, in this order, each with its time in seconds in a band above the picture:`
}

/** What the envelope says of a range that was searched and holds no picture change. */
export const NO_CHANGE = 'No abrupt picture change was found away from the ends of the range; frames are evenly spaced.'

/** What the envelope says of frames that each got a shot. */
export const PER_SHOT = 'frames are placed one per shot, more in the longer shots.'

/** True when the spec is the ffprobe run that lists the frame timestamps. */
export function isListing(spec: SubprocessSpawnSpec): boolean {
  return programOf(spec) === '/usr/bin/ffprobe' && spec.argv.includes('csv=p=0')
}

/** True when the spec is the ffmpeg run that looks for picture changes. */
export function isCutSearch(spec: SubprocessSpawnSpec): boolean {
  return programOf(spec) === '/usr/bin/ffmpeg' && spec.argv.includes('null')
}

/** True when the spec is the ffmpeg run that puts thumbnails on a sheet: the one that reads its standard input. */
export function isTiling(spec: SubprocessSpawnSpec): boolean {
  return programOf(spec) === '/usr/bin/ffmpeg' && spec.argv.includes('pipe:0')
}

/** True when the spec is an ffmpeg run that decodes one frame. */
export function isGrab(spec: SubprocessSpawnSpec): boolean {
  return programOf(spec) === '/usr/bin/ffmpeg' && spec.argv.includes('image2pipe') && !isTiling(spec)
}

/** A healthy clip: the probe answers, the frames are listed, the picture never changes, every frame decodes. */
export function defaultRun(spec: SubprocessSpawnSpec): ScriptedRun {
  if (isProbe(spec)) return { stdout: [PROBE_JSON] }
  if (isCutSearch(spec)) return { stdout: [] }
  return isListing(spec) ? { stdout: [listed(STEADY)] } : { stdout: [JPEG_16X16] }
}

/** A handler for a healthy clip whose search for picture changes goes as scripted. */
export function searches(run: ScriptedRun | ((spec: SubprocessSpawnSpec) => ScriptedRun)): (spec: SubprocessSpawnSpec) => ScriptedRun {
  return (spec) => {
    if (!isCutSearch(spec)) return defaultRun(spec)
    return typeof run === 'function' ? run(spec) : run
  }
}

/** A handler for a healthy clip whose picture changes at `cuts`. */
export function cutsAt(cuts: readonly ScriptedCut[]): (spec: SubprocessSpawnSpec) => ScriptedRun {
  return searches({ stdout: [scenes(cuts)] })
}

/** A handler for a clip that probes and lists healthily and whose frame grabs go as scripted. */
export function grabs(run: ScriptedRun | ((spec: SubprocessSpawnSpec) => ScriptedRun)): (spec: SubprocessSpawnSpec) => ScriptedRun {
  return (spec) => {
    if (!isGrab(spec)) return defaultRun(spec)
    return typeof run === 'function' ? run(spec) : run
  }
}

/** A handler for a healthy clip whose thumbnails are put on sheets as scripted. */
export function tiles(run: ScriptedRun | ((spec: SubprocessSpawnSpec) => ScriptedRun)): (spec: SubprocessSpawnSpec) => ScriptedRun {
  return (spec) => {
    if (!isTiling(spec)) return defaultRun(spec)
    return typeof run === 'function' ? run(spec) : run
  }
}

/** A handler for a clip whose frames sit at `frameSeconds`, with an optional probe of its own. */
export function clipWith(
  frameSeconds: readonly number[], startSeconds = 0, probe = PROBE_JSON,
): (spec: SubprocessSpawnSpec) => ScriptedRun {
  return (spec) => {
    if (isProbe(spec)) return { stdout: [probe] }
    if (isCutSearch(spec)) return { stdout: [] }
    return isListing(spec) ? { stdout: [listed(frameSeconds, startSeconds)] } : { stdout: [JPEG_16X16] }
  }
}

let dir = ''
let home = ''

/** Give every test of the calling spec a workspace directory and a harness home of its own. */
export function useVideoWorkspace(): void {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'neo-read-video-'))
    home = await mkdtemp(join(tmpdir(), 'neo-read-video-home-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
    await rm(home, { recursive: true, force: true })
  })
}

/** The workspace directory of the running test. */
export function workDir(): string {
  return dir
}

/** The harness home of the running test. */
export function homeDir(): string {
  return home
}

interface SetupOptions {
  attachments?: boolean
  subprocess?: boolean
  llm?: boolean
  storeConfig?: { maxImageBytes?: number; maxImagePixels?: number; maxImagesPerMessage?: number; maxMessageImageBytes?: number }
  toolMode?: ToolConfig['mode']
  /** The config of the tool suite itself; without one it takes its defaults. */
  toolFs?: ToolFs.Config
}

export async function setup(options: SetupOptions = {}) {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, { mode: options.toolMode ?? 'native' })
  if (options.toolMode === 'code') await ctx.plugin(FakeRuntime)
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  await ctx.plugin(FsPolicy)
  if (options.attachments !== false) await ctx.plugin(LocalAttachmentStore, { neoHome: home, ...options.storeConfig })
  if (options.subprocess !== false) await ctx.plugin(FakeSubprocess)
  if (options.llm !== false) {
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['visual'], new CatalogAdapter([
      { provider: 'visual', id: 'vision-model', name: 'Vision', inputModalities: ['text', 'image'] },
      { provider: 'visual', id: 'text-model', name: 'Text', inputModalities: ['text'] },
    ]))
  }
  await ctx.plugin(ToolFs, options.toolFs ?? {})
  const subprocess = (options.subprocess === false ? undefined : ctx.subprocess) as FakeSubprocess
  return { ctx, subprocess }
}

/** A fake calling agent pinned to one routed provider/model. */
export function agentOn(model: string | undefined, header: object = { cwd: dir }): object {
  return {
    options: {},
    session: {
      header,
      requestHeader: () => (model === undefined ? undefined : { config: { provider: 'visual', model } }),
      append: () => undefined,
    },
  }
}

let callCounter = 0
export function call(ctx: Context, name: string, args: unknown, agent?: object, signal: AbortSignal = testToolSignal) {
  return ctx.tools.execute({
    signal,
    callId: CallId(`video-call-${++callCounter}`),
    name,
    arguments: args,
    ...agent ? { agent: agent as never } : {},
  })
}

export function readVideo(ctx: Context, args: unknown, agent: object | undefined = agentOn('vision-model'), signal?: AbortSignal) {
  return call(ctx, 'read_video', args, agent, signal)
}

export function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('')
}

/** The `-ss` timestamp of every frame grab, in spawn order. */
export function grabbedAt(subprocess: FakeSubprocess): string[] {
  return subprocess.spawns.filter(isGrab).map(spec => spec.argv[spec.argv.indexOf('-ss') + 1] as string)
}

export async function clip(name = 'clip.mp4'): Promise<string> {
  await writeFile(join(dir, name), 'not parsed by these tests')
  return join(dir, name)
}
