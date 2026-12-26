/**
 * `watch_video` against the host's real ffmpeg and ffprobe, through the real
 * subprocess, filesystem, attachment and session providers. The videos are
 * generated here with ffmpeg's built-in sources, so no binary fixture is
 * checked in, and the clip each call cuts is read back with ffprobe. The model
 * is a scripted route, except in the last test, where the real `llm-pi-ai`
 * adapter sends the clip to a loopback chat-completions server. The suite
 * skips itself on a host without ffmpeg or whose ffmpeg has no libx264; no
 * test needs a model or a network.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import type { ExecFileSyncOptions } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Context } from '@neo/cordis'
import type { FileAttachmentRef } from '@neo/attachment'
import LocalAttachmentStore from '@neo/attachment-local'
import LocalFileSystem from '@neo/fs-local'
import { CallId, LlmRuntime } from '@neo/llm'
import * as LlmPiAi from '@neo/llm-pi-ai'
import SessionStore, { SessionId } from '@neo/session'
import LocalSubprocessRuntime from '@neo/subprocess-local'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime from '@neo/tools'
import * as ToolFs from '@neo/tool-fs'
import { closeMockServers, mockServer, textEvents } from '../../../llm/llm-pi-ai/tests/mock-server.ts'
import type { WatchAgent } from '../src/video-watch-request.ts'
import type { VideoWatchValue } from '../src/watch-video.ts'
import { WatchAdapter } from './watch-video-kit.ts'
import type { Watcher } from './watch-video-kit.ts'

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0
const HAS_ENCODER = HAS_FFMPEG && spawnSync('ffmpeg', ['-hide_banner', '-encoders'], { encoding: 'utf8' }).stdout.includes('libx264')

const QUESTION = 'What does the picture show?'
const KEY_ENV = 'WATCH_E2E_KEY'

/** The two files whose picture starts five seconds after their sound. */
const LATE_PICTURE = ['latepic.mp4', 'latepic.mkv']

let dir: string
let home: string
/** True when this ffmpeg could write the quarter-turned video. */
let hasTurnedVideo = false
/** True when this ffmpeg could write the video that stores a frame only when the picture changes. */
let hasHeldVideo = false

function ffmpeg(...args: string[]): void {
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] })
}

/** A solid colour for two seconds, or for `seconds`, at ten pictures a second, or at `rate`, as one lavfi input. */
function colour(name: string, seconds = 2, rate = 10): string[] {
  return ['-f', 'lavfi', '-i', `color=c=${name}:s=320x240:r=${rate}:d=${seconds}`]
}

beforeAll(async () => {
  if (!HAS_ENCODER) return
  dir = await mkdtemp(join(tmpdir(), 'neo-watch-video-e2e-'))
  home = await mkdtemp(join(tmpdir(), 'neo-watch-video-e2e-home-'))
  // Eight seconds of a moving pattern at 30 frames a second, with sound, a title and a chapter.
  await writeFile(join(dir, 'chapters.txt'), ';FFMETADATA1\ntitle=Holiday at the lake\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=4000\ntitle=Arrival\n')
  ffmpeg(
    '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=8', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=8', '-i', 'chapters.txt',
    '-map', '0:v', '-map', '1:a', '-map_metadata', '2', '-map_chapters', '2', '-c:v', 'mpeg4', '-q:v', '4', '-c:a', 'aac', 'pattern.mp4',
  )
  // Red, green, blue, two seconds each.
  ffmpeg(
    ...colour('red'), ...colour('green'), ...colour('blue'),
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]', '-map', '[v]', '-c:v', 'mpeg4', '-q:v', '2', 'colours.mp4',
  )
  // The same six seconds in a container whose clock starts at 100 s.
  ffmpeg('-i', 'colours.mp4', '-c', 'copy', '-output_ts_offset', '100', 'late.mkv')
  // The same six seconds of picture under ten seconds of sound: the file runs four seconds longer than its picture.
  ffmpeg('-i', 'colours.mp4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', 'longsound.mp4')
  // Two and a half seconds at 30 pictures a second that turn from red to blue at 1.1 s and from blue to green at 1.9 s:
  // the first a little before the middle of a picture of a clip of four a second, the second a little after one.
  ffmpeg(
    ...colour('red', 1.1, 30), ...colour('blue', 0.8, 30), ...colour('green', 0.6, 30),
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]', '-map', '[v]', '-c:v', 'mpeg4', '-q:v', '2', 'step.mp4',
  )
  // Eleven seconds of sound over a picture that starts at 5 s: red until 8 s, blue until 11 s. A copy cut out of a longer
  // file can start like that, in either container.
  ffmpeg(...colour('red', 3), ...colour('blue', 3), '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-c:v', 'mpeg4', '-q:v', '2', 'redblue.mp4')
  for (const file of LATE_PICTURE) {
    ffmpeg(
      '-itsoffset', '5', '-i', 'redblue.mp4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=11',
      '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', file,
    )
  }
  // Thirty seconds that state thirty and hold ten: a download that stopped. The index comes first, so the file still opens.
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=30', '-c:v', 'mpeg4', '-q:v', '6', '-movflags', '+faststart', 'whole.mp4')
  const whole = await readFile(join(dir, 'whole.mp4'))
  await writeFile(join(dir, 'cutshort.mp4'), whole.subarray(0, Math.floor(whole.length / 3)))
  // A picture of 320x240 whose pixels are 3 wide to 2 tall: it is shown as 480x240.
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=3', '-vf', 'setsar=3/2', '-c:v', 'mpeg4', '-q:v', '4', 'widepixels.mp4')
  // A picture with an odd width and an odd height.
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=323x241:r=10:d=3', '-c:v', 'mpeg4', '-q:v', '4', 'odd.mkv')
  // A picture taller than a clip is.
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=10:d=2', '-c:v', 'mpeg4', '-q:v', '6', 'tall.mkv')
  // The same size stored upright, as a phone held upright records it without a rotation tag.
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=10:d=2', '-c:v', 'mpeg4', '-q:v', '6', 'upright.mkv')
  // A strip far wider than a widescreen picture, and less tall than a clip.
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=1600x90:r=10:d=2', '-c:v', 'mpeg4', '-q:v', '6', 'strip.mkv')
  try {
    ffmpeg('-display_rotation', '90', '-i', 'pattern.mp4', '-c', 'copy', '-an', '-t', '3', 'turned.mp4')
    hasTurnedVideo = true
  } catch {
    // ffmpeg before 6.0 has no -display_rotation; the rotation test skips itself.
  }
  try {
    // The six seconds of colours storing one frame per colour, at 0 s, 2 s and 4 s, each held for two seconds. Screen recorders
    // write files like it.
    ffmpeg(
      ...colour('red'), ...colour('green'), ...colour('blue'),
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,mpdecimate[v]', '-map', '[v]', '-fps_mode', 'vfr', '-c:v', 'mpeg4', '-q:v', '2',
      // Without this the last frame is stored as lasting a tenth of a second and the file as running 4.1 s.
      '-bsf:v', 'setts=duration=2/TB', 'held.mp4',
    )
    // The same three pictures under twelve seconds of sound: the last one, stored at 4 s, stays on screen to the end.
    ffmpeg('-i', 'held.mp4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', 'heldsound.mp4')
    // Three pictures in Matroska, at 0 s, 2 s and 4.1 s, under seven seconds of sound. Matroska does not say how long a
    // picture stays, and the last one is stored a little before the middle of a picture of a clip of four a second.
    ffmpeg(
      ...colour('red'), ...colour('green', 2.1), ...colour('blue', 1.9), '-f', 'lavfi', '-i', 'sine=frequency=440:duration=7',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,mpdecimate[v]', '-map', '[v]', '-map', '3:a', '-fps_mode', 'vfr',
      '-c:v', 'mpeg4', '-q:v', '2', '-c:a', 'aac', 'heldlast.mkv',
    )
    hasHeldVideo = true
  } catch {
    // ffmpeg before 5.1 has no -fps_mode; the held-picture tests skip themselves.
  }
}, 120_000)

afterAll(async () => {
  if (!HAS_ENCODER) return
  await rm(dir, { recursive: true, force: true })
  await rm(home, { recursive: true, force: true })
})

afterEach(async () => {
  await closeMockServers()
  vi.unstubAllEnvs()
})

/** What a test sets of the clip; the tool is on for twenty seconds a call in all of them. */
type ClipSettings = Pick<ToolFs.Config, 'videoWatchHeight' | 'videoWatchFps' | 'videoWatchMaxBytes'>

/** The part of a chat-completions body these tests read. */
interface ChatBody {
  messages: { role: string; content: { type: string; text?: string; input_video?: { data: string } }[] }[]
}

/** The real providers around a scripted route that declares video input. */
async function toolStack(toolFs: ClipSettings = {}): Promise<{ ctx: Context; adapter: WatchAdapter }> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, { mode: 'native' })
  await ctx.plugin(SessionStore)
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  await ctx.plugin(LocalAttachmentStore, { neoHome: home })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(LlmRuntime)
  const adapter = new WatchAdapter()
  ctx.llm.registerAdapter(['visual'], adapter)
  await ctx.plugin(ToolFs, { videoWatchMaxSeconds: 20, ...toolFs })
  return { ctx, adapter }
}

let callCounter = 0

/** One call of the tool, by an agent on `route` whose session works in the directory of the suite. */
async function watchVideo(ctx: Context, args: unknown, route = { provider: 'visual', model: 'watch-model' }) {
  const id = ++callCounter
  const session = ctx.sessions.create(SessionId(`watch-e2e-${id}`), { meta: { cwd: dir } })
  const agent = { options: route, session } satisfies Watcher
  const result = await ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`watch-e2e-${id}`),
    name: 'watch_video',
    arguments: args,
    // The tool reads the two members a `Watcher` has; the type of a call asks for the whole agent.
    agent: agent as WatchAgent,
  })
  const text = result.content.filter(block => block.type === 'text').map(block => (block as { text: string }).text).join('')
  const record = session.events.find(event => event.type === 'video-watch/request')
  const video = record?.type === 'video-watch/request' ? record.data.messages[0]?.content.find(block => block.type === 'video') : undefined
  return {
    isError: result.isError,
    text,
    value: (result.isError ? undefined : result.value) as VideoWatchValue | undefined,
    /** The clip the request named, when one was sent. */
    ref: (video as { attachment: FileAttachmentRef } | undefined)?.attachment,
  }
}

/** What ffprobe reads in a stored clip. */
interface ClipFacts {
  format: { format_name: string; tags?: Record<string, string> }
  streams: { codec_type: string; codec_name: string; pix_fmt: string; width: number; height: number; avg_frame_rate: string }[]
  chapters: unknown[]
  /** When each picture of the clip is shown, in seconds on the clock of the clip, in order. */
  times: number[]
}

/** Under this in all three of its colours, out of 255, a picture is black. */
const DARK = 40

let clipCounter = 0

/** Write a stored clip into the directory of the suite, where the programs can read it. */
async function clipFile(ctx: Context, ref: FileAttachmentRef): Promise<string> {
  const name = `stored-${++clipCounter}.mkv`
  await writeFile(join(dir, name), (await ctx.attachments.readFile(ref)).data)
  return name
}

/** Read a stored clip back with ffprobe. */
async function clipFacts(ctx: Context, ref: FileAttachmentRef): Promise<ClipFacts> {
  const name = await clipFile(ctx, ref)
  const options: ExecFileSyncOptions = { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  const shown = execFileSync('ffprobe', ['-v', 'error', '-show_format', '-show_streams', '-show_chapters', '-of', 'json', name], options) as string
  const listed = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', name], options) as string
  const times = listed.trim().split(/\r?\n/).map(Number).toSorted((one, other) => one - other)
  return { ...JSON.parse(shown) as Omit<ClipFacts, 'times'>, times }
}

/** Which of red, green and blue fills each picture of a stored clip, or that it is black, in the order the clip shows them. */
async function coloursOf(ctx: Context, ref: FileAttachmentRef): Promise<string[]> {
  const name = await clipFile(ctx, ref)
  // Every picture averaged down to one pixel, three bytes each.
  const pixels = execFileSync(
    'ffmpeg',
    ['-nostdin', '-v', 'error', '-i', name, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'],
    { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] },
  )
  return Array.from({ length: pixels.length / 3 }, (_, picture) => {
    const [red = 0, green = 0, blue = 0] = pixels.subarray(picture * 3, picture * 3 + 3)
    if (Math.max(red, green, blue) < DARK) return 'black'
    if (red > green && red > blue) return 'red'
    return green > blue ? 'green' : 'blue'
  })
}

describe.skipIf(!HAS_ENCODER)('watch_video over the real ffmpeg', () => {
  it('cuts the stretch as H.264 in Matroska at the height and the rate set, and leaves sound, title and chapters behind', async () => {
    const { ctx } = await toolStack({ videoWatchHeight: 240, videoWatchFps: 4 })
    const watched = await watchVideo(ctx, { file_path: 'pattern.mp4', question: QUESTION, start: 2, end: 5 })
    expect(watched.isError).toBe(false)
    expect(watched.text).toContain('Watched as video from 2 s to 5 s; the whole video runs 8 s.')

    const ref = watched.ref as FileAttachmentRef
    expect(ref).toMatchObject({ mediaType: 'video/x-matroska', name: 'pattern.mp4 2-5 s.mkv' })
    const facts = await clipFacts(ctx, ref)
    expect(facts.format.format_name).toBe('matroska,webm')
    // One stream, and it is the picture: no sound came along.
    expect(facts.streams.map(stream => stream.codec_type)).toEqual(['video'])
    expect(facts.streams[0]).toMatchObject({ codec_name: 'h264', pix_fmt: 'yuv420p', height: 240, avg_frame_rate: '4/1' })
    // 640x360 at a height of 240 is 426.67 wide: the nearest even width.
    expect(facts.streams[0]?.width).toBe(426)
    // Three seconds at four pictures a second, on a clock that starts at zero.
    expect(facts.times).toEqual([0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25, 2.5, 2.75])
    expect(facts.chapters).toEqual([])
    expect(JSON.stringify(facts.format.tags ?? {})).not.toContain('Holiday')
    // What the call reports of the clip is what the clip is.
    expect(watched.value?.clip).toEqual({ bytes: ref.bytes, width: 426, height: 240, fps: 4, seconds: 3 })
    await ctx.fiber.dispose()
  })

  it('watches to the end of the video when no end is given and the video is shorter than a call goes', async () => {
    const { ctx } = await toolStack({ videoWatchFps: 2 })
    const watched = await watchVideo(ctx, { file_path: 'pattern.mp4', question: QUESTION, start: 6.5 })
    expect(watched.text).toContain('Watched as video from 6.5 s to 8 s; the whole video runs 8 s.')
    const facts = await clipFacts(ctx, watched.ref as FileAttachmentRef)
    expect(facts.times).toEqual([0, 0.5, 1])
    // The video is as tall as a clip is: its height is kept.
    expect(facts.streams[0]).toMatchObject({ width: 640, height: 360 })
    await ctx.fiber.dispose()
  })

  it('cuts the stretch that was asked for, in a container whose clock starts late too', async () => {
    const { ctx } = await toolStack()
    for (const file of ['colours.mp4', 'late.mkv']) {
      const watched = await watchVideo(ctx, { file_path: file, question: QUESTION, start: 2.5, end: 5 })
      expect(watched.isError).toBe(false)
      const ref = watched.ref as FileAttachmentRef
      // Green until 4 s of the video, which is 1.5 s of the clip at four pictures a second, and blue after it.
      expect(await coloursOf(ctx, ref)).toEqual([...Array<string>(6).fill('green'), ...Array<string>(4).fill('blue')])
      expect((await clipFacts(ctx, ref)).times).toEqual([0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.25])
    }
    await ctx.fiber.dispose()
  })

  it('cuts one stretch to the same bytes each time, so the store keeps one clip for it', async () => {
    const { ctx } = await toolStack()
    const first = await watchVideo(ctx, { file_path: 'pattern.mp4', question: QUESTION, start: 1, end: 4 })
    const second = await watchVideo(ctx, { file_path: 'pattern.mp4', question: 'A second question about the same stretch.', start: 1, end: 4 })
    const other = await watchVideo(ctx, { file_path: 'pattern.mp4', question: QUESTION, start: 1, end: 4.5 })
    expect([first.isError, second.isError, other.isError]).toEqual([false, false, false])
    const [firstRef, secondRef, otherRef] = [first, second, other].map(watched => watched.ref as FileAttachmentRef)
    // The store names a file by its bytes: one name for the two cuts of one stretch, another for a different stretch.
    expect(secondRef?.attachmentId).toBe(firstRef?.attachmentId)
    expect(otherRef?.attachmentId).not.toBe(firstRef?.attachmentId)
    await ctx.fiber.dispose()
  })

  it('shows on each picture of a clip what was on screen at the middle of the time it stands for', async () => {
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'step.mp4', question: QUESTION })
    expect(watched.isError).toBe(false)
    // A picture of the clip stands for a quarter of a second. `step.mp4` turns blue at 1.1 s, so the picture for 1 s to
    // 1.25 s is blue, as the screen is at 1.125 s; it turns green at 1.9 s, so the one for 1.75 s to 2 s is still blue, as
    // the screen is at 1.875 s. Four red, four blue and two green.
    expect(await coloursOf(ctx, watched.ref as FileAttachmentRef)).toEqual(
      [...Array<string>(4).fill('red'), ...Array<string>(4).fill('blue'), ...Array<string>(2).fill('green')],
    )
    await ctx.fiber.dispose()
  })

  it('cuts a video whose height and width are odd, at an even size', async () => {
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'odd.mkv', question: QUESTION })
    expect(watched.isError).toBe(false)
    const facts = await clipFacts(ctx, watched.ref as FileAttachmentRef)
    // 241 rows are not enlarged to 360: they come out as 240, and the 323 columns as 322.
    expect(facts.streams[0]).toMatchObject({ codec_name: 'h264', width: 322, height: 240 })
    expect(watched.value?.clip).toMatchObject({ width: 322, height: 240, seconds: 3 })
    expect(facts.times).toHaveLength(12)
    await ctx.fiber.dispose()
  })

  it('cuts a video whose pixels are not square at the shape it is shown in, with square pixels', async () => {
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'widepixels.mp4', question: QUESTION })
    expect(watched.isError).toBe(false)
    const facts = await clipFacts(ctx, watched.ref as FileAttachmentRef)
    // 320x240 stored with pixels 3 wide to 2 tall is shown as 480x240, and the clip is that.
    expect(facts.streams[0]).toMatchObject({ codec_name: 'h264', width: 480, height: 240, sample_aspect_ratio: '1:1' })
    expect(watched.value?.clip).toMatchObject({ width: 480, height: 240 })
    await ctx.fiber.dispose()
  })

  it('scales a taller video down to the height of a clip', async () => {
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'tall.mkv', question: QUESTION })
    const facts = await clipFacts(ctx, watched.ref as FileAttachmentRef)
    expect(facts.streams[0]).toMatchObject({ width: 640, height: 360 })
    expect(watched.value?.clip).toMatchObject({ width: 640, height: 360 })
    await ctx.fiber.dispose()
  })

  it('bounds an upright video by its width, at the size its picture has lying on its side', async () => {
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'upright.mkv', question: QUESTION })
    expect(watched.isError).toBe(false)
    const facts = await clipFacts(ctx, watched.ref as FileAttachmentRef)
    // 720x1280 comes out 360x640: the pixels of the 640x360 clip of `tall.mkv`.
    expect(facts.streams[0]).toMatchObject({ codec_name: 'h264', width: 360, height: 640 })
    expect(watched.value?.clip).toMatchObject({ width: 360, height: 640 })
    await ctx.fiber.dispose()
  })

  it('bounds a very wide video by its width too, though it is less tall than a clip', async () => {
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'strip.mkv', question: QUESTION })
    expect(watched.isError).toBe(false)
    const facts = await clipFacts(ctx, watched.ref as FileAttachmentRef)
    // 1600x90 is not left at its 90 rows: its 1600 columns come down to the 640 of a widescreen clip.
    expect(facts.streams[0]).toMatchObject({ codec_name: 'h264', width: 640, height: 36 })
    expect(watched.value?.clip).toMatchObject({ width: 640, height: 36 })
    await ctx.fiber.dispose()
  })

  it('cuts a quarter-turned video the way it is displayed', async ({ skip }) => {
    if (!hasTurnedVideo) skip()
    const { ctx } = await toolStack({ videoWatchHeight: 320 })
    const watched = await watchVideo(ctx, { file_path: 'turned.mp4', question: QUESTION, end: 1 })
    expect(watched.isError).toBe(false)
    const facts = await clipFacts(ctx, watched.ref as FileAttachmentRef)
    // Stored 640x360 and shown 360x640: the clip is upright, and the bound of 320 is on its width. 16/9 of 320 is 568.89.
    expect(facts.streams[0]).toMatchObject({ width: 320, height: 568 })
    expect(watched.value?.clip).toMatchObject({ width: 320, height: 568 })
    await ctx.fiber.dispose()
  })

  it('refuses a clip larger than the deployment accepts, and sends nothing', async () => {
    const { ctx, adapter } = await toolStack({ videoWatchMaxBytes: 4000 })
    const watched = await watchVideo(ctx, { file_path: 'pattern.mp4', question: QUESTION })
    expect(watched.isError).toBe(true)
    expect(watched.text).toMatch(/cannot watch ".*pattern\.mp4": the clip of 0 s to 8 s is larger than the 4000 bytes/)
    expect(watched.text).toContain('is larger than the 4000 bytes this deployment accepts for one clip; ask for a shorter range')
    expect(adapter.requests).toEqual([])
    await ctx.fiber.dispose()
  })

  it('refuses a file that is no video in the words read_video uses for it', async () => {
    await writeFile(join(dir, 'notes.mp4'), 'these are notes, not a video\n')
    const { ctx, adapter } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'notes.mp4', question: QUESTION })
    expect(watched.isError).toBe(true)
    expect(watched.text).toMatch(/cannot read ".*notes\.mp4" as a video: it is not a readable \.mp4 file/)
    expect(adapter.requests).toEqual([])
    await ctx.fiber.dispose()
  })

  it('sends through the real adapter the clip ffmpeg cut, between the two texts', async () => {
    vi.stubEnv(KEY_ENV, 'test-key')
    const server = await mockServer([{ events: textEvents }])
    const { ctx } = await toolStack()
    await ctx.plugin(LlmPiAi, {
      providers: {
        'acme-gateway': {
          apiKeyEnv: KEY_ENV,
          api: 'openai-completions',
          baseURL: `${server.url}/v1`,
          videoInputMaxBytes: 4 * 1024 * 1024,
          models: [{ id: 'acme-watch', contextWindow: 65_536, maxTokens: 4096, input: ['text', 'image', 'video'] }],
        },
      },
    })
    const watched = await watchVideo(ctx, { file_path: 'colours.mp4', question: QUESTION, start: 1, end: 3 }, { provider: 'acme-gateway', model: 'acme-watch' })
    expect(watched.isError).toBe(false)
    // The answer of the endpoint, marked as the report it is.
    expect(watched.text).toContain('\n> hello\n</content>')

    const [body] = server.requests as ChatBody[]
    const parts = body?.messages[1]?.content ?? []
    expect(parts.map(part => part.type)).toEqual(['text', 'input_video', 'text'])
    expect(parts[0]?.text).toBe('The clip that follows is the stretch from 1 s to 3 s of the video "colours.mp4": second 0 of the clip is second 1 of the video.')
    expect(parts[2]?.text).toBe(QUESTION)
    const sent = Buffer.from(parts[1]?.input_video?.data ?? '', 'base64')
    // A Matroska file, and byte for byte the one the store holds.
    expect(sent.subarray(0, 4)).toEqual(Buffer.from([0x1A, 0x45, 0xDF, 0xA3]))
    expect(sent.equals(Buffer.from((await ctx.attachments.readFile(watched.ref as FileAttachmentRef)).data))).toBe(true)
    await ctx.fiber.dispose()
  })
})

describe.skipIf(!HAS_ENCODER)('a video that stores a picture only when it changes', () => {
  // `held.mp4` stores its pictures at 0 s, 2 s and 4 s and runs six seconds.
  it('opens its clip with the picture on screen when the stretch starts, at second zero of the clip', async ({ skip }) => {
    if (!hasHeldVideo) skip()
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'held.mp4', question: QUESTION, start: 1, end: 3 })
    expect(watched.isError).toBe(false)
    const ref = watched.ref as FileAttachmentRef
    // Red is on screen from 1 s to 2 s of the video, though it was stored at 0 s, and green after it.
    expect(await coloursOf(ctx, ref)).toEqual([...Array<string>(4).fill('red'), ...Array<string>(4).fill('green')])
    expect((await clipFacts(ctx, ref)).times).toEqual([0, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75])
    await ctx.fiber.dispose()
  })

  it('shows the picture that is held through a stretch in which none is stored', async ({ skip }) => {
    if (!hasHeldVideo) skip()
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'held.mp4', question: QUESTION, start: 0.5, end: 1.5 })
    expect(watched.isError).toBe(false)
    expect(await coloursOf(ctx, watched.ref as FileAttachmentRef)).toEqual(Array<string>(4).fill('red'))
    await ctx.fiber.dispose()
  })

  it('shows a picture for as long as it is held once the stretch holds the moment it was stored', async ({ skip }) => {
    if (!hasHeldVideo) skip()
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'held.mp4', question: QUESTION, end: 3 })
    expect(watched.isError).toBe(false)
    // Red from 0 s to 2 s and green from 2 s to 3 s, four pictures a second.
    expect(await coloursOf(ctx, watched.ref as FileAttachmentRef)).toEqual([...Array<string>(8).fill('red'), ...Array<string>(4).fill('green')])
    await ctx.fiber.dispose()
  })

  it('holds the last picture the file stores to the end of a stretch that contains it', async ({ skip }) => {
    if (!hasHeldVideo) skip()
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'held.mp4', question: QUESTION, start: 2.5, end: 6 })
    expect(watched.isError).toBe(false)
    const ref = watched.ref as FileAttachmentRef
    // Green until 4 s of the video and the blue stored then until 6 s: fourteen pictures in three and a half seconds.
    expect(await coloursOf(ctx, ref)).toEqual([...Array<string>(6).fill('green'), ...Array<string>(8).fill('blue')])
    expect((await clipFacts(ctx, ref)).times).toHaveLength(14)
    await ctx.fiber.dispose()
  })

  it('shows the last picture the file stores in a stretch that starts after it', async ({ skip }) => {
    if (!hasHeldVideo) skip()
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'held.mp4', question: QUESTION, start: 4.5, end: 6 })
    expect(watched.isError).toBe(false)
    expect(await coloursOf(ctx, watched.ref as FileAttachmentRef)).toEqual(Array<string>(6).fill('blue'))
    await ctx.fiber.dispose()
  })

  it('shows the last picture seconds after it was stored, where the file runs on under it', async ({ skip }) => {
    if (!hasHeldVideo) skip()
    const { ctx } = await toolStack()
    // `heldsound.mp4` stores its last picture at 4 s and runs twelve: at 9 s that picture has been on screen for five seconds.
    const watched = await watchVideo(ctx, { file_path: 'heldsound.mp4', question: QUESTION, start: 9, end: 11 })
    expect(watched.isError).toBe(false)
    expect(watched.text).toContain('Watched as video from 9 s to 11 s; the whole video runs 12 s.')
    expect(await coloursOf(ctx, watched.ref as FileAttachmentRef)).toEqual(Array<string>(8).fill('blue'))
    await ctx.fiber.dispose()
  })

  it('shows the last picture of a Matroska file from the picture of the clip it is on screen in, and holds it', async ({ skip }) => {
    if (!hasHeldVideo) skip()
    const { ctx } = await toolStack()
    // `heldlast.mkv` stores its last picture at 4.1 s and nothing after it that would tell how long it stays.
    const watched = await watchVideo(ctx, { file_path: 'heldlast.mkv', question: QUESTION, start: 2.5, end: 6 })
    expect(watched.isError).toBe(false)
    // Green on the six pictures for 2.5 s to 4 s, and blue from the one for 4 s to 4.25 s on: at its middle, 4.125 s, the
    // blue picture is on screen. Eight of them, to the end of the stretch.
    expect(await coloursOf(ctx, watched.ref as FileAttachmentRef)).toEqual([...Array<string>(6).fill('green'), ...Array<string>(8).fill('blue')])
    await ctx.fiber.dispose()
  })
})

describe.skipIf(!HAS_ENCODER)('a file that runs longer than its picture', () => {
  it('holds the last picture to the end of a stretch that starts while there is one', async () => {
    const { ctx } = await toolStack()
    // `longsound.mp4` has six seconds of picture under ten of sound, and states ten.
    const watched = await watchVideo(ctx, { file_path: 'longsound.mp4', question: QUESTION, start: 5, end: 10 })
    expect(watched.isError).toBe(false)
    expect(watched.text).toContain('Watched as video from 5 s to 10 s; the whole video runs 10 s.')
    const ref = watched.ref as FileAttachmentRef
    // One second of blue from the file and four seconds of it held: five seconds at four pictures a second.
    expect(await coloursOf(ctx, ref)).toEqual(Array<string>(20).fill('blue'))
    expect((await clipFacts(ctx, ref)).streams.map(stream => stream.codec_type)).toEqual(['video'])
    await ctx.fiber.dispose()
  })

  it('holds the last picture in a stretch that starts seconds after the picture ended', async () => {
    const { ctx } = await toolStack()
    // The picture of `longsound.mp4` ends at 6 s: the stretch starts two seconds after that.
    const watched = await watchVideo(ctx, { file_path: 'longsound.mp4', question: QUESTION, start: 8, end: 10 })
    expect(watched.isError).toBe(false)
    expect(await coloursOf(ctx, watched.ref as FileAttachmentRef)).toEqual(Array<string>(8).fill('blue'))
    await ctx.fiber.dispose()
  })
})

describe.skipIf(!HAS_ENCODER)('a file whose picture starts after the file does', () => {
  // `latepic.mp4` and `latepic.mkv` have sound from 0 s and a picture from 5 s: red until 8 s, blue until 11 s.
  it('shows black for a stretch that ends before the picture starts, not the picture that comes later', async () => {
    const { ctx } = await toolStack()
    for (const file of LATE_PICTURE) {
      const watched = await watchVideo(ctx, { file_path: file, question: QUESTION, start: 0, end: 4 })
      expect(watched.isError).toBe(false)
      const ref = watched.ref as FileAttachmentRef
      // Four seconds at four pictures a second, on a clock that starts at zero.
      expect(await coloursOf(ctx, ref)).toEqual(Array<string>(16).fill('black'))
      expect((await clipFacts(ctx, ref)).times).toEqual(Array.from({ length: 16 }, (_, picture) => picture / 4))
    }
    await ctx.fiber.dispose()
  })

  it('shows black until the second the picture starts at, and each picture from the second it is on screen', async () => {
    const { ctx } = await toolStack()
    for (const file of LATE_PICTURE) {
      const watched = await watchVideo(ctx, { file_path: file, question: QUESTION, start: 0, end: 11 })
      expect(watched.isError).toBe(false)
      expect(watched.text).toContain('Watched as video from 0 s to 11 s; the whole video runs 11')
      // Five seconds of black, three of red and three of blue.
      expect(await coloursOf(ctx, watched.ref as FileAttachmentRef)).toEqual([
        ...Array<string>(20).fill('black'), ...Array<string>(12).fill('red'), ...Array<string>(12).fill('blue'),
      ])
      expect(watched.text).not.toContain('Warning:')
    }
    await ctx.fiber.dispose()
  })

  it('starts the picture at its own second in a stretch that starts just before it', async () => {
    const { ctx } = await toolStack()
    for (const file of LATE_PICTURE) {
      const watched = await watchVideo(ctx, { file_path: file, question: QUESTION, start: 4.5, end: 6.5 })
      expect(watched.isError).toBe(false)
      expect(await coloursOf(ctx, watched.ref as FileAttachmentRef)).toEqual([...Array<string>(2).fill('black'), ...Array<string>(6).fill('red')])
    }
    await ctx.fiber.dispose()
  })
})

describe.skipIf(!HAS_ENCODER)('a file that holds less than it states', () => {
  it('cuts a clip of the whole stretch and warns that ffmpeg reported errors reading it', async () => {
    const { ctx } = await toolStack()
    // `cutshort.mp4` states thirty seconds and holds the first ten.
    const watched = await watchVideo(ctx, { file_path: 'cutshort.mp4', question: QUESTION, start: 0, end: 20 })
    expect(watched.isError).toBe(false)
    const caution = watched.value?.caution
    expect(caution).toEqual(expect.any(String))
    expect(caution).not.toBe('')
    expect(watched.text).toContain(
      'Watched as video from 0 s to 20 s; the whole video runs 30 s.\n'
      + 'Warning: ffmpeg reported errors while it read that stretch. The file may be damaged or cut short, '
      + 'and the clip may show a still or black picture where the file gave none. '
      + `The first line ffmpeg wrote, which can hold text of the file: "${caution}"\n`,
    )
    // The address ffmpeg tags its lines with is not in it.
    expect(caution).not.toMatch(/ @ (?:0x)?[0-9a-f]{6,}\]/iu)
    // The clip runs the twenty seconds all the same: what the file did not give is a picture that stands still.
    const { times } = await clipFacts(ctx, watched.ref as FileAttachmentRef)
    expect(times).toHaveLength(80)
    expect(times.at(-1)).toBe(19.75)
    await ctx.fiber.dispose()
  })

  it('refuses a stretch past what the file holds, where ffmpeg complains of nothing and the clip would be black', async () => {
    const { ctx } = await toolStack()
    const watched = await watchVideo(ctx, { file_path: 'cutshort.mp4', question: QUESTION, start: 20, end: 25 })
    expect(watched.isError).toBe(true)
    expect(watched.text).toContain(
      'the file gave nothing of its picture for 20 s to 25 s, neither a picture stored there nor an earlier one to hold; '
      + 'it is probably cut short or damaged, and an earlier range may still be there to watch',
    )
    // The same stretch of the file that is whole is cut.
    const whole = await watchVideo(ctx, { file_path: 'whole.mp4', question: QUESTION, start: 20, end: 25 })
    expect(whole.isError).toBe(false)
    expect(whole.text).not.toContain('Warning:')
    await ctx.fiber.dispose()
  })
})
