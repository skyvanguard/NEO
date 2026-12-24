/**
 * `read_video` against the host's real ffmpeg and ffprobe, through the real
 * subprocess, filesystem and attachment providers. The clips are generated
 * here with ffmpeg's built-in sources and encoders, so no binary fixture is
 * checked in. The suite skips itself on a host without ffmpeg; the last test
 * also needs a live image-capable model (`LLM_API_KEY`, `LLM_BASE_URL`).
 */

import { execFileSync, spawnSync } from 'node:child_process'
import type { ExecFileSyncOptions } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@neo/cordis'
import AgentLoop from '@neo/agent-loop'
import { mountAgentLoopTestDependencies } from '@neo/agent-loop-testkit'
import type { ImageAttachmentRef } from '@neo/attachment'
import LocalAttachmentStore from '@neo/attachment-local'
import LocalFileSystem from '@neo/fs-local'
import * as FsPolicy from '@neo/fs-observation-policy'
import { CallId, createUserMessage, LlmAdapter, LlmRuntime } from '@neo/llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@neo/llm'
import * as LlmPiAi from '@neo/llm-pi-ai'
import { SessionId } from '@neo/session'
import LocalSubprocessRuntime from '@neo/subprocess-local'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime from '@neo/tools'
import * as ToolFs from '@neo/tool-fs'
import { waitForIdle } from './harness.ts'

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0

/** A route that declares image input; these tests never generate. */
class VisionRoute extends LlmAdapter {
  override listModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([])
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, inputModalities: ['text', 'image'] })
  }

  override stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('the tool-level tests never generate')
  }
}

let dir: string
let home: string
/** True when this ffmpeg could write the quarter-turned clip. */
let hasTurnedClip = false
/** True when this ffmpeg could write the clip that stores a frame only when the picture changes. */
let hasHeldClip = false

function ffmpeg(...args: string[]): void {
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] })
}

/** What ffmpeg writes to its standard output: a file made this way cannot be given its duration afterwards. */
function ffmpegPiped(...args: string[]): Buffer {
  const options: ExecFileSyncOptions = { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 }
  return execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args, 'pipe:1'], options) as Buffer
}

/** A solid colour for two seconds, as one lavfi input. */
function colour(name: string): string[] {
  return ['-f', 'lavfi', '-i', `color=c=${name}:s=320x240:r=10:d=2`]
}

beforeAll(async () => {
  if (!HAS_FFMPEG) return
  dir = await mkdtemp(join(tmpdir(), 'neo-read-video-e2e-'))
  home = await mkdtemp(join(tmpdir(), 'neo-read-video-e2e-home-'))
  // Red, green, blue, two seconds each, with a silent audio track.
  ffmpeg(
    ...colour('red'), ...colour('green'), ...colour('blue'), '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono',
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]', '-map', '[v]', '-map', '3:a',
    '-c:v', 'mpeg4', '-q:v', '2', '-c:a', 'aac', '-t', '6', 'colours.mp4',
  )
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=10:d=3', '-c:v', 'mpeg4', '-q:v', '2', 'pattern.mkv')
  try {
    ffmpeg('-display_rotation', '90', '-i', 'colours.mp4', '-c', 'copy', '-an', 'turned.mp4')
    hasTurnedClip = true
  } catch {
    // ffmpeg before 6.0 has no -display_rotation; the rotation test skips itself.
  }
  try {
    // The same six seconds storing one frame per colour: at 0 s, 2 s and 4 s. Screen recorders write files like it.
    ffmpeg(
      ...colour('red'), ...colour('green'), ...colour('blue'), '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,mpdecimate[v]', '-map', '[v]', '-map', '3:a',
      '-fps_mode', 'vfr', '-c:v', 'mpeg4', '-q:v', '2', '-c:a', 'aac', '-t', '6', 'held.mp4',
    )
    hasHeldClip = true
  } catch {
    // ffmpeg before 5.1 has no -fps_mode; the held-picture test skips itself.
  }
  ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=1:d=1', '-frames:v', '1', '-c:v', 'mpeg4', '-q:v', '2', 'single.mkv')
  // The pattern clip again, in a container whose clock starts at 100 s.
  ffmpeg('-i', 'pattern.mkv', '-c', 'copy', '-output_ts_offset', '100', 'late.mkv')
  // And once more as a browser's recorder would leave it: written to a pipe, so it states no duration.
  await writeFile(join(dir, 'streamed.mkv'), ffmpegPiped('-i', 'pattern.mkv', '-c', 'copy', '-f', 'matroska'))
  // And as a download that stopped part way leaves it: the header still states three seconds, the frames end sooner.
  const whole = await readFile(join(dir, 'pattern.mkv'))
  await writeFile(join(dir, 'cut.mkv'), whole.subarray(0, Math.floor(whole.length * 0.6)))
  await writeFile(join(dir, 'playlist.mp4'), '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nfile:///etc/hostname\n#EXT-X-ENDLIST\n')
}, 60_000)

afterAll(async () => {
  if (!HAS_FFMPEG) return
  await rm(dir, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
})

async function toolStack(storeConfig: { maxImagePixels?: number } = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, { mode: 'native' })
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  await ctx.plugin(FsPolicy)
  await ctx.plugin(LocalAttachmentStore, { neoHome: home, ...storeConfig })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['visual'], new VisionRoute())
  await ctx.plugin(ToolFs)
  return ctx
}

let callCounter = 0
async function readVideo(ctx: Context, args: unknown) {
  const result = await ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`video-e2e-${++callCounter}`),
    name: 'read_video',
    arguments: args,
    agent: {
      options: {},
      session: { header: { cwd: dir }, requestHeader: () => ({ config: { provider: 'visual', model: 'vision' } }), append: () => undefined },
    } as never,
  })
  const text = result.content.filter(block => block.type === 'text').map(block => (block as { text: string }).text).join('')
  const frames = result.content.filter(block => block.type === 'image').map(block => (block as unknown as { attachment: ImageAttachmentRef }).attachment)
  return { isError: result.isError, text, frames }
}

/** Which of red, green and blue fills a stored frame, as ffmpeg itself averages it down to one pixel. */
async function colourOf(ctx: Context, frame: ImageAttachmentRef): Promise<string> {
  const stored = await ctx.attachments.readImage(frame)
  const pixel = execFileSync(
    'ffmpeg',
    ['-nostdin', '-v', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
    { input: stored.data, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  return ['red', 'green', 'blue'][pixel.indexOf(Math.max(...pixel))] as string
}

describe.skipIf(!HAS_FFMPEG)('read_video over the real ffmpeg', () => {
  it('returns frames in order, at the source size when that is smaller than the default width', async () => {
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'colours.mp4', frames: 6 })
    expect(isError).toBe(false)
    expect(text).toContain('mpeg4 video, 320x240 px, 10 fps, 6 s, with an audio track (not included)')
    expect(text).toContain('6 frames follow as images, in this order:\n1. 0.5 s\n2. 1.5 s\n3. 2.5 s\n4. 3.5 s\n5. 4.5 s\n6. 5.5 s\n</content>')
    expect(frames).toHaveLength(6)
    for (const frame of frames) expect(frame).toMatchObject({ mediaType: 'image/jpeg', width: 320, height: 240 })
    // The images follow in the order of the list: two of each colour, as the clip shows them.
    expect(await Promise.all(frames.map(frame => colourOf(ctx, frame)))).toEqual(['red', 'red', 'green', 'green', 'blue', 'blue'])
    // And each is the very frame a read of that one instant returns.
    for (const [index, at] of [0.5, 1.5, 2.5, 3.5, 4.5, 5.5].entries()) {
      const single = await readVideo(ctx, { file_path: 'colours.mp4', start: at, end: at })
      expect(single.frames.map(frame => frame.attachmentId)).toEqual([frames[index]!.attachmentId])
    }
    await ctx.fiber.dispose()
  })

  it('scales frames down to the requested width and samples a range or one instant', async () => {
    const ctx = await toolStack()
    const small = await readVideo(ctx, { file_path: 'pattern.mkv', frames: 2, width: 160 })
    expect(small.isError).toBe(false)
    expect(small.text).toContain('mpeg4 video, 640x360 px, 10 fps, 3 s, no audio track')
    expect(small.frames.map(frame => [frame.width, frame.height])).toEqual([[160, 90], [160, 90]])

    const range = await readVideo(ctx, { file_path: 'colours.mp4', start: 4, end: 6, frames: 2 })
    expect(range.text).toContain('1. 4.5 s\n2. 5.5 s\n</content>')
    const instant = await readVideo(ctx, { file_path: 'colours.mp4', start: 5, end: 5 })
    expect(instant.frames).toHaveLength(1)
    // Both lie in the blue segment, and the whole-video read above showed blue differs from red.
    const red = await readVideo(ctx, { file_path: 'colours.mp4', start: 1, end: 1 })
    expect(red.frames[0]!.attachmentId).not.toBe(instant.frames[0]!.attachmentId)
    await ctx.fiber.dispose()
  })

  it('returns the picture on screen at each instant of a clip that stores a frame only when the picture changes', async (test) => {
    if (!hasHeldClip) test.skip()
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'held.mp4', frames: 6 })
    expect(isError).toBe(false)
    expect(text).toContain('3 frames follow as images, in this order:\n1. 0.5 s to 1.5 s (unchanged)\n2. 2.5 s to 3.5 s (unchanged)\n3. 4.5 s to 5.5 s (unchanged)\n</content>')
    expect(new Set(frames.map(frame => frame.attachmentId)).size).toBe(3)

    // A seek to 1.5 s itself lands on the next stored frame, the green one; the picture on screen is still the red one.
    const early = await readVideo(ctx, { file_path: 'held.mp4', start: 1.5, end: 1.5 })
    expect(early.frames.map(frame => frame.attachmentId)).toEqual([frames[0]!.attachmentId])
    // Past the last stored frame a seek finds nothing; the blue picture is still on screen.
    const late = await readVideo(ctx, { file_path: 'held.mp4', start: 5.9, end: 5.9 })
    expect(late.frames.map(frame => frame.attachmentId)).toEqual([frames[2]!.attachmentId])
    await ctx.fiber.dispose()
  })

  it('reads a video of a single frame, one whose container clock starts late, and one that states no duration', async () => {
    const ctx = await toolStack()
    const single = await readVideo(ctx, { file_path: 'single.mkv' })
    expect(single.isError).toBe(false)
    expect(single.frames).toHaveLength(1)
    expect(single.text).toContain('1 frame follows as an image:\n1. ')

    const plain = await readVideo(ctx, { file_path: 'pattern.mkv', frames: 3 })
    const offset = await readVideo(ctx, { file_path: 'late.mkv', frames: 3 })
    expect(offset.isError).toBe(false)
    expect(offset.text).toContain('3 frames follow as images, in this order:\n1. 0.5 s\n2. 1.5 s\n3. 2.5 s\n</content>')
    expect(offset.text).toContain('10 fps, 3 s, no audio track')
    // The same packets under shifted timestamps: the same three pictures, each a different one.
    expect(offset.frames.map(frame => frame.attachmentId)).toEqual(plain.frames.map(frame => frame.attachmentId))
    expect(new Set(offset.frames.map(frame => frame.attachmentId)).size).toBe(3)

    // No stated duration: the length comes from the frames, and the pictures are the same again.
    const streamed = await readVideo(ctx, { file_path: 'streamed.mkv', frames: 3 })
    expect(streamed.isError).toBe(false)
    expect(streamed.text).toContain('10 fps, 3 s, no audio track\n3 frames follow as images, in this order:\n1. 0.5 s\n2. 1.5 s\n3. 2.5 s\n</content>')
    expect(streamed.frames.map(frame => frame.attachmentId)).toEqual(plain.frames.map(frame => frame.attachmentId))
    await ctx.fiber.dispose()
  })

  it('reads what is there of a file cut short, and says where its frames end', async () => {
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'cut.mkv', frames: 3 })
    expect(isError).toBe(false)
    // It still states its whole length, so the last instant is answered by the last frame there is.
    expect(text).toContain('mpeg4 video, 640x360 px, 10 fps, 3 s, no audio track\nWarning: the file was not read cleanly (')
    expect(text).toMatch(/it may be incomplete\. Its last readable frame is at 1\.\d+ s, and whatever is listed past that time is/)
    expect(text).toContain('3 frames follow as images, in this order:\n1. 0.5 s\n2. 1.5 s\n3. 2.5 s\n</content>')
    expect(frames).toHaveLength(3)

    // The whole file reads without a warning.
    const whole = await readVideo(ctx, { file_path: 'pattern.mkv', frames: 3 })
    expect(whole.text).not.toContain('Warning')
    expect(whole.frames.slice(0, 2).map(frame => frame.attachmentId)).toEqual(frames.slice(0, 2).map(frame => frame.attachmentId))
    expect(whole.frames[2]!.attachmentId).not.toBe(frames[2]!.attachmentId)
    await ctx.fiber.dispose()
  })

  it.skipIf(process.platform === 'win32')('reads a file whose name has a space and a colon', async () => {
    ffmpeg('-i', 'pattern.mkv', '-c', 'copy', 'file:take 2: final.mkv')
    const ctx = await toolStack()
    const { isError, frames } = await readVideo(ctx, { file_path: 'take 2: final.mkv', frames: 1 })
    expect(isError).toBe(false)
    expect(frames).toHaveLength(1)
    await ctx.fiber.dispose()
  })

  it('reports the displayed size of a quarter-turned video and returns upright frames', async (test) => {
    if (!hasTurnedClip) test.skip()
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'turned.mp4', frames: 1 })
    expect(isError).toBe(false)
    expect(text).toContain('240x320 px')
    expect(frames[0]).toMatchObject({ width: 240, height: 320 })
    await ctx.fiber.dispose()
  })

  it('refuses a playlist stored as .mp4 and a video stored under another container\'s extension', async () => {
    ffmpeg('-i', 'colours.mp4', '-c', 'copy', '-f', 'mp4', 'file:really-mp4.mkv')
    const ctx = await toolStack()
    const playlist = await readVideo(ctx, { file_path: 'playlist.mp4' })
    expect(playlist.isError).toBe(true)
    expect(playlist.text).toContain('it is not a readable .mp4 file')
    expect(playlist.frames).toEqual([])

    const mislabelled = await readVideo(ctx, { file_path: 'really-mp4.mkv' })
    expect(mislabelled.isError).toBe(true)
    expect(mislabelled.text).toContain('it is not a readable .mkv file')
    await ctx.fiber.dispose()
  })

  it('refuses a start past the end, and a picture larger than the limit', async () => {
    const ctx = await toolStack()
    const late = await readVideo(ctx, { file_path: 'colours.mp4', start: 30 })
    expect(late.isError).toBe(true)
    expect(late.text).toContain('start (30 s) is at or past its end (6 s)')
    await ctx.fiber.dispose()

    const strict = await toolStack({ maxImagePixels: 1000 })
    const tooLarge = await readVideo(strict, { file_path: 'colours.mp4', frames: 1 })
    expect(tooLarge.isError).toBe(true)
    expect(tooLarge.text).toContain('its pictures exceed the 1000 pixel limit for video frames')
    expect(tooLarge.frames).toEqual([])
    await strict.fiber.dispose()
  })
})

describe.skipIf(!HAS_FFMPEG || !process.env.LLM_API_KEY)('read_video with a live model', () => {
  it('lets the model say what a video shows, in order', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, { systemPrompt: { persona: 'You are a helpful assistant with tools. Keep replies terse.' } })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(LlmPiAi, {
      providers: {
        'neo-default-route': {
          api: 'openai-completions',
          baseURL: process.env.LLM_BASE_URL ?? 'http://127.0.0.1:8080/v1',
          apiKeyEnv: 'LLM_API_KEY',
          models: [{ id: 'neo-default-model', input: ['text', 'image'] }],
        },
      },
    })
    await ctx.plugin(LocalFileSystem, { cwd: dir })
    await ctx.plugin(FsPolicy)
    await ctx.plugin(LocalAttachmentStore, { neoHome: home })
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(ToolFs)
    const agent = ctx.agentLoop.create(SessionId('read-video-e2e'), { provider: 'neo-default-route', model: 'neo-default-model' })

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'The file colours.mp4 is in your working directory. Watch it and tell me which colours fill the screen, in order.' }],
      source: { kind: 'user' },
    }))
    await waitForIdle(ctx, agent)

    const events = [...agent.session.events]
    expect(events.filter(event => event.type === 'tool/call').map(event => event.data.name)).toContain('read_video')
    const answer = events
      .filter(event => event.type === 'assistant/message')
      .flatMap(event => event.data.message.content.filter(block => block.type === 'text').map(block => block.text))
      .at(-1)
    expect(answer).toMatch(/red[\s\S]*green[\s\S]*blue/i)
    await ctx.fiber.dispose()
  }, 300_000)
})
