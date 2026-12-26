/**
 * `read_video` against the host's real ffmpeg and ffprobe, through the real
 * subprocess, filesystem and attachment providers. The clips are generated
 * here with ffmpeg's built-in sources and encoders, so no binary fixture is
 * checked in. The suite skips itself on a host without ffmpeg; the last test
 * also needs a live image-capable model (`LLM_API_KEY`, `LLM_BASE_URL`).
 *
 * The tests of what is said in a range run the real ffmpeg over the sound and
 * a program that is no recognizer; the ones that need words written down need
 * the recognizer `read-audio.e2e.ts` does (`SPEECH_MODEL`, `SPEECH_VAD_MODEL`,
 * `SPEECH_PROGRAM` when it is not on `PATH`) and skip themselves without it,
 * and the last of them needs `SPEECH_SAMPLE` and `SPEECH_SAMPLE_WORD` too.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import type { ExecFileSyncOptions } from 'node:child_process'
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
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

const SPEECH_PROGRAM = process.env.SPEECH_PROGRAM ?? 'sherpa-onnx-vad-with-offline-asr'
const SPEECH_MODEL = process.env.SPEECH_MODEL
const SPEECH_VAD_MODEL = process.env.SPEECH_VAD_MODEL
const SPEECH_SAMPLE = process.env.SPEECH_SAMPLE
const SPEECH_SAMPLE_WORD = process.env.SPEECH_SAMPLE_WORD
const CAN_LISTEN = HAS_FFMPEG && SPEECH_MODEL !== undefined && SPEECH_VAD_MODEL !== undefined && spawnSync(SPEECH_PROGRAM, ['--help']).error === undefined
const HAS_SAMPLE = CAN_LISTEN && SPEECH_SAMPLE !== undefined && SPEECH_SAMPLE_WORD !== undefined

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
/** True when the last frame of the pattern clip was found where ffprobe says it is, and wiped. */
let hasWipedClip = false
/** True when this ffmpeg could write the clip whose pixel format changes part way. */
let hasMixedClip = false

function ffmpeg(...args: string[]): void {
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] })
}

/** What ffmpeg writes to its standard output: a file made this way cannot be given its duration afterwards. */
function ffmpegPiped(...args: string[]): Buffer {
  const options: ExecFileSyncOptions = { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 }
  return execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args, 'pipe:1'], options) as Buffer
}

/**
 * Copy a clip of MPEG-4 video with the data of its last frame wiped. The container still lists the frame, so a read
 * can land on it, and the decoder makes no picture of what is there.
 * @param source - the clip, in the directory of the suite.
 * @param target - the name of the copy.
 * @returns false when the frame does not start where ffprobe says its packet is, and nothing was written.
 */
async function wipeLastFrame(source: string, target: string): Promise<boolean> {
  const options: ExecFileSyncOptions = { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  const listed = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pos,size', '-of', 'csv=p=0:nk=0', source], options) as string
  const last = listed.trim().split('\n').at(-1) ?? ''
  const position = Number(/pos=(\d+)/.exec(last)?.[1])
  const size = Number(/size=(\d+)/.exec(last)?.[1])
  const data = await readFile(join(dir, source))
  // A frame of MPEG-4 video opens with this code, a few bytes into its block.
  const start = data.indexOf(Buffer.from([0, 0, 1, 0xB6]), position)
  if (!(start >= position && start < position + 16 && size > 0)) return false
  data.fill(0, start, Math.min(data.length, start + size))
  await writeFile(join(dir, target), data)
  return true
}

/** A solid colour for two seconds, or for `seconds`, as one lavfi input. */
function colour(name: string, seconds = 2): string[] {
  return ['-f', 'lavfi', '-i', `color=c=${name}:s=320x240:r=10:d=${seconds}`]
}

/** How long each shot of `uneven.mp4` lasts: red, green and blue in turn, 25.2 seconds in all. */
const UNEVEN_SHOTS = [5, 0.6, 0.6, 6, 0.8, 0.6, 5, 0.6, 6]

/** The line that announces `count` frames. */
function framesFollow(count: number): string {
  return `${count} frames follow as images, in this order, each with its time in seconds in a band above the picture:`
}

const ONE_FRAME = '1 frame follows as an image, with its time in seconds in a band above the picture:'
const NO_CHANGE = 'No abrupt picture change was found away from the ends of the range; frames are evenly spaced.'
const PER_SHOT = 'frames are placed one per shot, more in the longer shots.'

/** The cells of a band that reads `0.5`, as `bandOf` returns them. */
const BAND_HALF_SECOND = [
  '.###....#####',
  '#...#...#....',
  '#..##...####.',
  '#.#.#.......#',
  '##..#.......#',
  '#...#...#...#',
  '.###..#..###.',
]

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
  try {
    // Two seconds of red stored 4:2:0 and two of green stored 4:4:4, as one stream: the decoder changes its pixel format at 2 s.
    ffmpeg(...colour('red'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', 'mixed-1.ts')
    ffmpeg(...colour('green'), '-c:v', 'libx264', '-pix_fmt', 'yuv444p', 'mixed-2.ts')
    await writeFile(join(dir, 'mixed.txt'), 'file \'mixed-1.ts\'\nfile \'mixed-2.ts\'\n')
    ffmpeg('-f', 'concat', '-safe', '0', '-i', 'mixed.txt', '-c', 'copy', 'mixed.mkv')
    hasMixedClip = true
  } catch {
    // An ffmpeg without libx264, or whose libx264 writes no 4:4:4; the test of that clip skips itself.
  }
  ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=320x240:r=1:d=1', '-frames:v', '1', '-c:v', 'mpeg4', '-q:v', '2', 'single.mkv')
  // Nine shots of very different lengths: evenly spaced frames land in the long ones.
  ffmpeg(
    ...UNEVEN_SHOTS.flatMap((seconds, shot) => colour(['red', 'green', 'blue'][shot % 3] as string, seconds)),
    '-filter_complex', `${UNEVEN_SHOTS.map((_, shot) => `[${shot}:v]`).join('')}concat=n=${UNEVEN_SHOTS.length}:v=1:a=0[v]`, '-map', '[v]',
    '-c:v', 'mpeg4', '-q:v', '2', 'uneven.mp4',
  )
  // The same shots in a container whose clock starts at 100 s.
  ffmpeg('-i', 'uneven.mp4', '-c', 'copy', '-output_ts_offset', '100', 'late-uneven.mkv')
  // A picture narrower than the time written above it.
  ffmpeg('-f', 'lavfi', '-i', 'color=c=green:s=32x32:r=10:d=2', '-c:v', 'mpeg4', '-q:v', '2', 'narrow.mkv')
  // One picture as tall as a JPEG can be: the band above it has no row left.
  ffmpeg('-f', 'lavfi', '-i', 'color=c=red:s=16x65500:r=1:d=1', '-frames:v', '1', '-c:v', 'mjpeg', 'tall.mkv')
  // The pattern clip again, in a container whose clock starts at 100 s.
  ffmpeg('-i', 'pattern.mkv', '-c', 'copy', '-output_ts_offset', '100', 'late.mkv')
  // And once more as a browser's recorder would leave it: written to a pipe, so it states no duration.
  await writeFile(join(dir, 'streamed.mkv'), ffmpegPiped('-i', 'pattern.mkv', '-c', 'copy', '-f', 'matroska'))
  // And as a download that stopped part way leaves it: the header still states three seconds, the frames end sooner.
  const whole = await readFile(join(dir, 'pattern.mkv'))
  await writeFile(join(dir, 'cut.mkv'), whole.subarray(0, Math.floor(whole.length * 0.6)))
  // And with a last frame the container lists and no decoder makes a picture of.
  hasWipedClip = await wipeLastFrame('pattern.mkv', 'wiped.mkv')
  await writeFile(join(dir, 'playlist.mp4'), '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nfile:///etc/hostname\n#EXT-X-ENDLIST\n')
  if (!HAS_SAMPLE) return
  // The first twenty seconds of someone speaking under a picture, starting five seconds into the video.
  const sample = `talk${extname(SPEECH_SAMPLE).toLowerCase()}`
  await copyFile(SPEECH_SAMPLE, join(dir, sample))
  ffmpeg(
    '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=25', '-itsoffset', '5', '-t', '20', '-i', sample,
    '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'pcm_s16le', 'spoken.mkv',
  )
}, 120_000)

afterAll(async () => {
  if (!HAS_FFMPEG) return
  await rm(dir, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
})

async function toolStack(storeConfig: { maxImagePixels?: number } = {}, toolFs: ToolFs.Config = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, { mode: 'native' })
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  await ctx.plugin(FsPolicy)
  await ctx.plugin(LocalAttachmentStore, { neoHome: home, ...storeConfig })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['visual'], new VisionRoute())
  await ctx.plugin(ToolFs, toolFs)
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

/** A part of a stored image, in pixels from its top left corner. */
interface Region {
  x: number
  y: number
  width: number
  height: number
}

/**
 * Which of red, green and blue fills a stored frame, or a part of a stored
 * image, as ffmpeg itself averages it down to one pixel; `black` for one that
 * holds no picture.
 */
async function colourOf(ctx: Context, frame: ImageAttachmentRef, part?: Region): Promise<string> {
  const stored = await ctx.attachments.readImage(frame)
  const crop = part === undefined ? '' : `crop=${part.width}:${part.height}:${part.x}:${part.y},`
  const pixel = execFileSync(
    'ffmpeg',
    ['-nostdin', '-v', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-vf', `${crop}scale=1:1`, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
    { input: stored.data, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  const brightest = Math.max(...pixel)
  return brightest < 64 ? 'black' : ['red', 'green', 'blue'][pixel.indexOf(brightest)] as string
}

/**
 * What is written in the band above a stored frame of a 320-pixel-wide clip,
 * read back cell by cell: the digits are drawn two cells in from the left and
 * one down from the top, in cells of two pixels. For a thumbnail on a sheet,
 * `origin` is where the thumbnail starts on it.
 */
async function bandOf(ctx: Context, frame: ImageAttachmentRef, columns: number, origin = { x: 0, y: 0 }): Promise<string[]> {
  const stored = await ctx.attachments.readImage(frame)
  const gray = execFileSync(
    'ffmpeg',
    ['-nostdin', '-v', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-vf', 'format=gray', '-f', 'rawvideo', 'pipe:1'],
    { input: stored.data, stdio: ['pipe', 'pipe', 'pipe'] },
  )
  const cell = 2
  return Array.from({ length: 7 }, (_, row) => Array.from({ length: columns }, (__, column) => {
    const lit = gray[(origin.y + (1 + row) * cell + 1) * frame.width + origin.x + (2 + column) * cell + 1] as number
    return lit > 128 ? '#' : '.'
  }).join(''))
}

describe.skipIf(!HAS_FFMPEG)('read_video over the real ffmpeg', () => {
  it('returns frames in order, at the source size when that is smaller than the default width', async () => {
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'colours.mp4', frames: 6 })
    expect(isError).toBe(false)
    expect(text).toContain('mpeg4 video, 320x240 px, 10 fps, 6 s, with an audio track (not included)')
    // This red and this green are equally bright all over: the change between them shows in their colour only.
    expect(text).toContain(`Picture changes found at 2 s, 4 s (2 in all); ${PER_SHOT}\n${framesFollow(6)}\n1. 0.5 s\n2. 1.5 s\n3. 2.5 s\n4. 3.5 s\n5. 4.5 s\n6. 5.5 s\n</content>`)
    expect(frames).toHaveLength(6)
    // The 240 rows of the picture, under a band of 20.
    for (const frame of frames) expect(frame).toMatchObject({ mediaType: 'image/jpeg', width: 320, height: 260 })
    // The images follow in the order of the list: two of each colour, as the clip shows them.
    expect(await Promise.all(frames.map(frame => colourOf(ctx, frame)))).toEqual(['red', 'red', 'green', 'green', 'blue', 'blue'])
    // And each is the very frame a read of that one instant returns.
    for (const [index, at] of [0.5, 1.5, 2.5, 3.5, 4.5, 5.5].entries()) {
      const single = await readVideo(ctx, { file_path: 'colours.mp4', start: at, end: at })
      expect(single.frames.map(frame => frame.attachmentId)).toEqual([frames[index]!.attachmentId])
    }
    await ctx.fiber.dispose()
  })

  it('narrows a picture as tall as a JPEG can be by the least that leaves room for the band above it', async () => {
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'tall.mkv', frames: 1 })
    expect(isError).toBe(false)
    expect(text).toContain('mjpeg video, 16x65500 px, 1 fps, 1 s, no audio track')
    // Fifteen pixels wide the picture has 61406 rows; the image is as wide as the time written on it.
    expect(frames).toEqual([expect.objectContaining({ mediaType: 'image/jpeg', width: 36, height: 61428 })])
    // The search for picture changes compares it at a small fixed size, whatever its shape.
    const searched = await readVideo(ctx, { file_path: 'tall.mkv', frames: 2 })
    expect(searched.isError).toBe(false)
    expect(searched.text).toContain(NO_CHANGE)
    await ctx.fiber.dispose()
  })

  it('scales frames down to the requested width and samples a range or one instant', async () => {
    const ctx = await toolStack()
    const small = await readVideo(ctx, { file_path: 'pattern.mkv', frames: 2, width: 160 })
    expect(small.isError).toBe(false)
    expect(small.text).toContain('mpeg4 video, 640x360 px, 10 fps, 3 s, no audio track')
    // 90 rows of picture and 20 of band, on a canvas rounded up to a multiple of four.
    expect(small.frames.map(frame => [frame.width, frame.height])).toEqual([[160, 112], [160, 112]])

    const range = await readVideo(ctx, { file_path: 'colours.mp4', start: 4, end: 6, frames: 2 })
    expect(range.text).toContain('1. 4.5 s\n2. 5.5 s\n</content>')
    const instant = await readVideo(ctx, { file_path: 'colours.mp4', start: 5, end: 5 })
    expect(instant.frames).toHaveLength(1)
    expect(await colourOf(ctx, instant.frames[0]!)).toBe('blue')
    const red = await readVideo(ctx, { file_path: 'colours.mp4', start: 1, end: 1 })
    expect(await colourOf(ctx, red.frames[0]!)).toBe('red')
    await ctx.fiber.dispose()
  })

  it('returns the picture on screen at each instant of a clip that stores a frame only when the picture changes', async (test) => {
    if (!hasHeldClip) test.skip()
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'held.mp4', frames: 6 })
    expect(isError).toBe(false)
    expect(text).toContain(`${framesFollow(3)}\n1. 0.5 s to 1.5 s (unchanged)\n2. 2.5 s to 3.5 s (unchanged)\n3. 4.5 s to 5.5 s (unchanged)\n</content>`)
    expect(await Promise.all(frames.map(frame => colourOf(ctx, frame)))).toEqual(['red', 'green', 'blue'])
    // A frame that answers for several instants has the first of them written above it.
    expect(await bandOf(ctx, frames[0]!, 13)).toEqual(BAND_HALF_SECOND)

    // A seek to 1.5 s itself lands on the next stored frame, the green one; the picture on screen is still the red one.
    const early = await readVideo(ctx, { file_path: 'held.mp4', start: 1.5, end: 1.5 })
    expect(await Promise.all(early.frames.map(frame => colourOf(ctx, frame)))).toEqual(['red'])
    // Past the last stored frame a seek finds nothing; the blue picture is still on screen.
    const late = await readVideo(ctx, { file_path: 'held.mp4', start: 5.9, end: 5.9 })
    expect(await Promise.all(late.frames.map(frame => colourOf(ctx, frame)))).toEqual(['blue'])
    // The same picture read at another instant is another image: the time written above it differs.
    expect(early.frames[0]!.attachmentId).not.toBe(frames[0]!.attachmentId)
    await ctx.fiber.dispose()
  })

  it('reads a video of a single frame, one whose container clock starts late, and one that states no duration', async () => {
    const ctx = await toolStack()
    const single = await readVideo(ctx, { file_path: 'single.mkv' })
    expect(single.isError).toBe(false)
    expect(single.frames).toHaveLength(1)
    expect(single.text).toContain(`${ONE_FRAME}\n1. `)

    const plain = await readVideo(ctx, { file_path: 'pattern.mkv', frames: 3 })
    const offset = await readVideo(ctx, { file_path: 'late.mkv', frames: 3 })
    expect(offset.isError).toBe(false)
    expect(offset.text).toContain(`${NO_CHANGE}\n${framesFollow(3)}\n1. 0.5 s\n2. 1.5 s\n3. 2.5 s\n</content>`)
    expect(offset.text).toContain('10 fps, 3 s, no audio track')
    // The same packets under shifted timestamps: the same three pictures, each a different one.
    expect(offset.frames.map(frame => frame.attachmentId)).toEqual(plain.frames.map(frame => frame.attachmentId))
    expect(new Set(offset.frames.map(frame => frame.attachmentId)).size).toBe(3)

    // No stated duration: the length comes from the frames, and the pictures are the same again.
    const streamed = await readVideo(ctx, { file_path: 'streamed.mkv', frames: 3 })
    expect(streamed.isError).toBe(false)
    expect(streamed.text).toContain(`10 fps, 3 s, no audio track\n${NO_CHANGE}\n${framesFollow(3)}\n1. 0.5 s\n2. 1.5 s\n3. 2.5 s\n</content>`)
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
    expect(text).toContain(`${framesFollow(3)}\n1. 0.5 s\n2. 1.5 s\n3. 2.5 s\n</content>`)
    expect(frames).toHaveLength(3)

    // The whole file reads without a warning.
    const whole = await readVideo(ctx, { file_path: 'pattern.mkv', frames: 3 })
    expect(whole.text).not.toContain('Warning')
    expect(whole.frames.slice(0, 2).map(frame => frame.attachmentId)).toEqual(frames.slice(0, 2).map(frame => frame.attachmentId))
    expect(whole.frames[2]!.attachmentId).not.toBe(frames[2]!.attachmentId)
    await ctx.fiber.dispose()
  })

  it('goes on without a frame the decoder makes no picture of', async (test) => {
    if (!hasWipedClip) test.skip()
    const ctx = await toolStack()
    // The two instants fall on the last two frames, at 2.8 s and 2.9 s; the last one holds nothing to decode.
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'wiped.mkv', start: 2.75, end: 3, frames: 2 })
    // ffmpeg ends such a seek without a frame. Left to open its JPEG encoder on a guess, ffmpeg 8 and 9 fail there.
    expect(isError).toBe(false)
    expect(frames).toHaveLength(1)
    expect(text).toContain(`${ONE_FRAME}\n1. 2.813 s\n</content>`)
    // The frame that is left is the one the whole clip has there.
    const whole = await readVideo(ctx, { file_path: 'pattern.mkv', start: 2.8125, end: 2.8125 })
    expect(frames[0]!.attachmentId).toBe(whole.frames[0]!.attachmentId)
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
    expect(frames[0]).toMatchObject({ width: 240, height: 340 })
    await ctx.fiber.dispose()
  })

  it('puts a frame in every shot of a clip whose shots differ in length, where evenly spaced frames miss most of them', async () => {
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'uneven.mp4', frames: 9 })
    expect(isError).toBe(false)
    expect(text).toContain([
      'mpeg4 video, 320x240 px, 10 fps, 25.2 s, no audio track',
      `Picture changes found at 5 s, 5.6 s, 6.2 s, 12.2 s, 13 s, 13.6 s, 18.6 s, 19.2 s (8 in all); ${PER_SHOT}`,
      framesFollow(9),
      '1. 2.5 s',
      '2. 5.3 s',
      '3. 5.9 s',
      '4. 9.2 s',
      '5. 12.6 s',
      '6. 13.3 s',
      '7. 16.1 s',
      '8. 18.9 s',
      '9. 22.2 s',
      '</content>',
    ].join('\n'))
    expect(await Promise.all(frames.map(frame => colourOf(ctx, frame)))).toEqual(['red', 'green', 'blue', 'red', 'green', 'blue', 'red', 'green', 'blue'])
    await ctx.fiber.dispose()

    // The same nine frames spaced evenly land in five of the nine shots.
    const even = await toolStack({}, { videoCutSearchSeconds: 0 })
    const spaced = await readVideo(even, { file_path: 'uneven.mp4', frames: 9 })
    expect(spaced.text).toContain(`no audio track\n${framesFollow(9)}\n1. 1.4 s\n2. 4.2 s\n3. 7 s\n`)
    expect(await Promise.all(spaced.frames.map(frame => colourOf(even, frame)))).toEqual(['red', 'red', 'red', 'red', 'green', 'red', 'red', 'blue', 'blue'])
    await even.fiber.dispose()
  })

  it('finds the changes of a range, with fewer frames than shots, and in a container whose clock starts late', async () => {
    const ctx = await toolStack()
    const range = await readVideo(ctx, { file_path: 'uneven.mp4', start: 10, end: 20, frames: 6 })
    expect(range.text).toContain(`Picture changes found at 12.2 s, 13 s, 13.6 s, 18.6 s, 19.2 s (5 in all); ${PER_SHOT}\n${framesFollow(6)}\n1. 11.1 s\n2. 12.6 s\n3. 13.3 s\n4. 16.1 s\n5. 18.9 s\n6. 19.6 s\n</content>`)
    expect(await Promise.all(range.frames.map(frame => colourOf(ctx, frame)))).toEqual(['red', 'green', 'blue', 'red', 'green', 'blue'])

    const few = await readVideo(ctx, { file_path: 'uneven.mp4', frames: 4 })
    expect(few.text).toContain('(8 in all); with more shots than frames, the frames follow the strongest changes and some shots have none.')
    expect(few.frames).toHaveLength(4)

    const late = await readVideo(ctx, { file_path: 'late-uneven.mkv', frames: 9 })
    expect(late.isError).toBe(false)
    expect(late.text).toContain('Picture changes found at 5 s, 5.6 s, 6.2 s, 12.2 s, 13 s, 13.6 s, 18.6 s, 19.2 s (8 in all); ')
    expect(await Promise.all(late.frames.map(frame => colourOf(ctx, frame)))).toEqual(['red', 'green', 'blue', 'red', 'green', 'blue', 'red', 'green', 'blue'])
    // A range of it: the times ffmpeg prints count from where the range starts, not from the container's clock.
    const lateRange = await readVideo(ctx, { file_path: 'late-uneven.mkv', start: 10, end: 20, frames: 6 })
    expect(lateRange.text).toContain('Picture changes found at 12.2 s, 13 s, 13.6 s, 18.6 s, 19.2 s (5 in all); ')
    expect(await Promise.all(lateRange.frames.map(frame => colourOf(ctx, frame)))).toEqual(['red', 'green', 'blue', 'red', 'green', 'blue'])
    await ctx.fiber.dispose()
  })

  it('does not look for changes in a range longer than the deployment allows for the video, and says how long a range it searches', async () => {
    // One second of 1280x720 at 30 frames a second: 24 of this small clip at 10.
    const ctx = await toolStack({}, { videoCutSearchSeconds: 1 })
    const whole = await readVideo(ctx, { file_path: 'uneven.mp4', frames: 9 })
    expect(whole.isError).toBe(false)
    expect(whole.text).toContain(
      'Picture changes were not looked for, so frames are evenly spaced: the range is longer than the 24 s searched in this video. '
      + `Over a range that short, frames follow the picture changes.\n${framesFollow(9)}\n1. 1.4 s\n2. 4.2 s\n`,
    )
    const narrowed = await readVideo(ctx, { file_path: 'uneven.mp4', end: 24, frames: 9 })
    expect(narrowed.text).toContain('Picture changes found at 5 s, 5.6 s, 6.2 s, 12.2 s, 13 s, 13.6 s, 18.6 s, 19.2 s (8 in all); ')
    await ctx.fiber.dispose()
  })

  it('writes on each frame the second it was on screen at, above the picture', async () => {
    const ctx = await toolStack()
    const at = await readVideo(ctx, { file_path: 'colours.mp4', start: 2.5, end: 2.5 })
    expect(at.text).toContain(`${ONE_FRAME}\n1. 2.5 s\n</content>`)
    // The band reads 2.5, and the picture under it is the green one of that second.
    expect(await bandOf(ctx, at.frames[0]!, 13)).toEqual([
      '.###....#####',
      '#...#...#....',
      '....#...####.',
      '...#........#',
      '..#.........#',
      '.#......#...#',
      '#####.#..###.',
    ])
    expect(await colourOf(ctx, at.frames[0]!)).toBe('green')

    // A picture narrower than the text gets black to its right, so the text is whole.
    const narrow = await readVideo(ctx, { file_path: 'narrow.mkv', start: 0.5, end: 0.5 })
    expect(narrow.isError).toBe(false)
    expect(narrow.frames[0]).toMatchObject({ width: 36, height: 52 })
    // The band reads 0.5 to its last column.
    expect(await bandOf(ctx, narrow.frames[0]!, 13)).toEqual(BAND_HALF_SECOND)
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

/** A deployment that names `program` as its recognizer, and models that are not there. */
function speechConfig(program: string, speechMaxSeconds = 600): ToolFs.Config {
  return { speechProgram: program, speechModel: join(dir, 'no-model'), speechVadModel: join(dir, 'no-vad.onnx'), speechMaxSeconds }
}

/**
 * Where the thumbnail at a row and a column of a sheet lies, both counted from 0: four pixels of black lie between
 * every two thumbnails and around them all.
 * @param size - the size of each thumbnail, band included.
 * @returns the thumbnail's picture, under its band of twenty pixels, and where the thumbnail starts.
 */
function tileAt(size: { width: number; height: number }, row: number, column: number): { picture: Region; origin: Pick<Region, 'x' | 'y'> } {
  const origin = { x: 4 + column * (size.width + 4), y: 4 + row * (size.height + 4) }
  return { picture: { x: origin.x, y: origin.y + 20, width: size.width, height: size.height - 20 }, origin }
}

describe.skipIf(!HAS_FFMPEG)('an overview read over the real ffmpeg', () => {
  /**
   * A thumbnail of the 320x240 clips on a sheet of the default width: a picture of 312 by 234 under a band of twenty
   * pixels, on a canvas of rows in fours. Four of them and the gaps are 1268 pixels, within the 1280 of the default.
   */
  const WHOLE = { width: 312, height: 256 }

  it('puts the thumbnails of a read on one sheet, each where the list says and with its second above it', async () => {
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'colours.mp4', frames: 6, overview: true })
    expect(isError).toBe(false)
    expect(text).toContain(
      `; ${PER_SHOT}\n6 thumbnails follow on 1 image, a sheet of 4 columns read left to right and top to bottom, each with its time in seconds in a band above its picture. `
      + 'Their times, by row:\nrow 1: 0.5 s, 1.5 s, 2.5 s, 3.5 s\nrow 2: 4.5 s, 5.5 s\n</content>',
    )
    // One image, the sheet: four thumbnails across and two rows of them, with the gaps.
    expect(frames).toEqual([expect.objectContaining({ mediaType: 'image/jpeg', width: 1268, height: 2 * 256 + 3 * 4, name: 'colours.mp4 overview 1.jpg' })])
    const sheet = frames[0]!
    const places = [[0, 0], [0, 1], [0, 2], [0, 3], [1, 0], [1, 1], [1, 2], [1, 3]] as const
    const colours = await Promise.all(places.map(([row, column]) => colourOf(ctx, sheet, tileAt(WHOLE, row, column).picture)))
    // The clip is red, green and blue for two seconds each; the last row has two cells nothing was put in.
    expect(colours).toEqual(['red', 'red', 'green', 'green', 'blue', 'blue', 'black', 'black'])
    expect(await bandOf(ctx, sheet, 13, tileAt(WHOLE, 0, 0).origin)).toEqual(BAND_HALF_SECOND)
    // Every thumbnail carries the band of the frame a read of that one instant returns.
    for (const [index, at] of [0.5, 1.5, 2.5, 3.5, 4.5, 5.5].entries()) {
      const single = await readVideo(ctx, { file_path: 'colours.mp4', start: at, end: at })
      const [row, column] = places[index]!
      expect(await bandOf(ctx, sheet, 13, tileAt(WHOLE, row, column).origin)).toEqual(await bandOf(ctx, single.frames[0]!, 13))
    }
    await ctx.fiber.dispose()
  })

  it('starts a second sheet after sixteen thumbnails, with only the row its thumbnails need', async () => {
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'colours.mp4', frames: 20, overview: true })
    expect(isError).toBe(false)
    expect(text).toContain('20 thumbnails follow on 2 images, in this order, each a sheet of 4 columns read left to right and top to bottom, ')
    expect(text).toContain('Their times, by sheet and row:\nsheet 1, row 1: 0.143 s, 0.429 s, 0.714 s, 1 s\n')
    expect(text).toContain('\nsheet 1, row 4: 3.571 s, 3.857 s, 4.167 s, 4.5 s\nsheet 2, row 1: 4.833 s, 5.167 s, 5.5 s, 5.833 s\n</content>')
    expect(frames.map(frame => [frame.width, frame.height, frame.name])).toEqual([
      [1268, 4 * 256 + 5 * 4, 'colours.mp4 overview 1.jpg'],
      [1268, 256 + 2 * 4, 'colours.mp4 overview 2.jpg'],
    ])
    // The first and the last thumbnail of the first sheet, and the last of the second.
    expect(await colourOf(ctx, frames[0]!, tileAt(WHOLE, 0, 0).picture)).toBe('red')
    expect(await colourOf(ctx, frames[0]!, tileAt(WHOLE, 3, 3).picture)).toBe('blue')
    expect(await colourOf(ctx, frames[1]!, tileAt(WHOLE, 0, 3).picture)).toBe('blue')
    // The eighth instant is the first past the change at two seconds.
    expect(await colourOf(ctx, frames[0]!, tileAt(WHOLE, 1, 2).picture)).toBe('red')
    expect(await colourOf(ctx, frames[0]!, tileAt(WHOLE, 1, 3).picture)).toBe('green')
    await ctx.fiber.dispose()
  })

  it('keeps every thumbnail of a picture narrower than its time, whatever the length of each time', async () => {
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'narrow.mkv', frames: 5, overview: true })
    expect(isError).toBe(false)
    // Times of one and of three characters: handed thumbnails of two widths, ffmpeg starts the sheet over.
    expect(text).toContain('Their times, by row:\nrow 1: 0.2 s, 0.6 s, 1 s, 1.4 s\nrow 2: 1.8 s\n</content>')
    // Each thumbnail is as wide as the longest time, 36 pixels, over a picture of 32 rows.
    const thumbnail = { width: 36, height: 52 }
    expect(frames.map(frame => [frame.width, frame.height])).toEqual([[4 * 36 + 5 * 4, 2 * 52 + 3 * 4]])
    const places = [[0, 0], [0, 1], [0, 2], [0, 3], [1, 0], [1, 1]] as const
    const pictures = places.map(([row, column]) => ({ ...tileAt(thumbnail, row, column).picture, width: 32 }))
    expect(await Promise.all(pictures.map(picture => colourOf(ctx, frames[0]!, picture)))).toEqual(['green', 'green', 'green', 'green', 'green', 'black'])
    await ctx.fiber.dispose()
  })

  it('keeps every thumbnail of a video whose pixel format changes part way', async (test) => {
    if (!hasMixedClip) test.skip()
    const ctx = await toolStack()
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'mixed.mkv', frames: 4, overview: true })
    expect(isError).toBe(false)
    expect(text).toContain('h264 video, 320x240 px, 10 fps, 4 s, no audio track\n')
    expect(text).toContain('Their times, by row:\nrow 1: 0.5 s, 1.5 s, 2.5 s, 3.5 s\n</content>')
    expect(frames.map(frame => [frame.width, frame.height])).toEqual([[1268, 256 + 2 * 4]])
    // Thumbnails encoded as their pictures are stored would be 4:2:0 and then 4:4:4. Handed those, ffmpeg starts the
    // sheet over at the third and exits with 0: the two green ones in the first two cells, and nothing in the others.
    const colours = await Promise.all([0, 1, 2, 3].map(column => colourOf(ctx, frames[0]!, tileAt(WHOLE, 0, column).picture)))
    expect(colours).toEqual(['red', 'red', 'green', 'green'])
    // A read by frames returns each picture as it is stored, on either side of the change.
    const byFrames = await readVideo(ctx, { file_path: 'mixed.mkv', frames: 2 })
    expect(byFrames.isError).toBe(false)
    expect(await Promise.all(byFrames.frames.map(frame => colourOf(ctx, frame)))).toEqual(['red', 'green'])
    await ctx.fiber.dispose()
  })

  it('takes the width as that of a sheet, and narrows the thumbnails for a sheet to have no more pixels than an image may', async () => {
    const ctx = await toolStack()
    const half = await readVideo(ctx, { file_path: 'uneven.mp4', overview: true, width: 640 })
    expect(half.isError).toBe(false)
    // Sixteen thumbnails of 152 by 114 under their bands, one in every shot and more in the long ones: with the gaps,
    // a sheet of 628 pixels, the widest on the grid that is no wider than the 640 asked for.
    expect(half.text).toContain('16 thumbnails follow on 1 image, ')
    expect(half.frames.map(frame => [frame.width, frame.height])).toEqual([[4 * 152 + 5 * 4, 4 * 136 + 5 * 4]])
    await ctx.fiber.dispose()

    const tight = await toolStack({ maxImagePixels: 300_000 })
    const fitted = await readVideo(tight, { file_path: 'uneven.mp4', overview: true })
    expect(fitted.isError).toBe(false)
    expect(fitted.text).toContain('16 thumbnails follow on 1 image, ')
    const [sheet] = fitted.frames
    // At 312 pixels a thumbnail the sheet would have 1,323,792.
    expect(sheet!.width * sheet!.height).toBeLessThanOrEqual(300_000)
    expect(sheet!.width * sheet!.height).toBeGreaterThan(280_000)
    await tight.fiber.dispose()
  })
})

describe.skipIf(!HAS_FFMPEG)('what is said in the range of a read, over the real ffmpeg', () => {
  it('returns the frames and says that the host has no recognizer', async () => {
    const ctx = await toolStack({}, speechConfig('no-such-recognizer-on-this-host'))
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'colours.mp4', frames: 3 })
    expect(isError).toBe(false)
    expect(frames).toHaveLength(3)
    expect(text).toContain([
      'mpeg4 video, 320x240 px, 10 fps, 6 s, with an audio track',
      `Picture changes found at 2 s, 4 s (2 in all); ${PER_SHOT}`,
      'What is said was not transcribed: the speech recognizer "no-such-recognizer-on-this-host" was not found on the host.',
      `${framesFollow(3)}\n1. 1 s\n2. 3 s\n3. 5 s\n</content>`,
    ].join('\n'))
    await ctx.fiber.dispose()
  })

  it('gets the sound of the range out of the file, and returns the frames when what it is handed to fails', async () => {
    // Node is no recognizer: it ends at once over the arguments one takes. By then ffmpeg has decoded the sound of
    // the range into the scratch file, under the guards of the video.
    const ctx = await toolStack({}, speechConfig(process.execPath))
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'colours.mp4', start: 1, end: 5, frames: 2 })
    expect(isError).toBe(false)
    expect(frames).toHaveLength(2)
    // The last line node wrote: the last of the arguments it does not know.
    expect(text).toMatch(/\nWhat is said was not transcribed: the speech recognizer failed \(.*bad option: --num-threads=4\)\.\n2 frames /)
    expect(text).toContain('\n1. 1.5 s\n2. 3.5 s\n</content>')
    expect(await Promise.all(frames.map(frame => colourOf(ctx, frame)))).toEqual(['red', 'green'])
    await ctx.fiber.dispose()
  })

  it('starts nothing for a video without sound, a range over the bound, or a call that asks for the frames alone', async () => {
    const ctx = await toolStack({}, speechConfig('no-such-recognizer-on-this-host', 2))
    const mute = await readVideo(ctx, { file_path: 'pattern.mkv', frames: 2 })
    expect(mute.isError).toBe(false)
    expect(mute.text).toContain(`640x360 px, 10 fps, 3 s, no audio track\n${NO_CHANGE}\n${framesFollow(2)}\n`)

    const long = await readVideo(ctx, { file_path: 'colours.mp4', frames: 3 })
    expect(long.isError).toBe(false)
    expect(long.frames).toHaveLength(3)
    expect(long.text).toContain(
      'What is said was not transcribed: the range is longer than the 2 s one call transcribes. Narrow the range, or call read_audio for the sound alone.\n'
      + framesFollow(3),
    )

    const alone = await readVideo(ctx, { file_path: 'colours.mp4', start: 0, end: 2, frames: 1, transcript: false })
    expect(alone.text).toContain(`6 s, with an audio track (not included; read_audio transcribes it)\n${ONE_FRAME}\n1. 1 s\n</content>`)
    await ctx.fiber.dispose()
  })
})

describe.skipIf(!CAN_LISTEN)('what is said in the range of a read, over the real recognizer', () => {
  /** The deployment of these tests: the recognizer the host has. */
  function listening(): ToolFs.Config {
    return { speechProgram: SPEECH_PROGRAM, speechModel: SPEECH_MODEL as string, speechVadModel: SPEECH_VAD_MODEL as string }
  }

  it('says that nothing is said in a video whose sound holds no speech', async () => {
    const ctx = await toolStack({}, listening())
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'colours.mp4', frames: 3 })
    expect(isError).toBe(false)
    expect(frames).toHaveLength(3)
    expect(text).toMatch(/with an audio track\nPicture changes found at[^\n]+\nNo speech was found from 0 s to 6(\.0\d*)? s\.\n3 frames /)
    expect(text).toContain(`${framesFollow(3)}\n1. 1 s\n2. 3 s\n3. 5 s\n</content>`)
    await ctx.fiber.dispose()
  }, 120_000)

  it.skipIf(!HAS_SAMPLE)('lists what is said among the frames, each line at the second of the video it starts', async () => {
    const ctx = await toolStack({}, listening())
    const { isError, text, frames } = await readVideo(ctx, { file_path: 'spoken.mkv', frames: 5 })
    expect(isError).toBe(false)
    expect(frames).toHaveLength(5)
    expect(text.toLowerCase()).toContain((SPEECH_SAMPLE_WORD as string).toLowerCase())
    expect(text).toContain('Below, by time: the frames, numbered, and what is said from 0 s to 25 s, each line in brackets at the second it starts:\n')
    const listed = text.slice(text.indexOf('second it starts:\n')).split('\n').slice(1, -1)
    // Every line is a frame or a line of speech, and the list runs in the order of the video.
    const seconds = listed.map((line) => {
      const at = /^(?:\[(\d+(?:\.\d+)?)\] |\d+\. (\d+(?:\.\d+)?) s)/.exec(line)
      expect(at, line).not.toBeNull()
      return Number(at?.[1] ?? at?.[2])
    })
    expect(seconds).toEqual(seconds.toSorted((one, other) => one - other))
    expect(listed.filter(line => /^\d+\. /.test(line))).toHaveLength(5)
    // The sound starts five seconds into the video, and so does what is said.
    const firstLine = Number(/^\[(\d+(?:\.\d+)?)\] /m.exec(text)?.[1])
    expect(firstLine).toBeGreaterThanOrEqual(5)
    await ctx.fiber.dispose()
  }, 300_000)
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
