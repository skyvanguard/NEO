/**
 * Where `read_video` places the frames of a read, over the REAL local
 * filesystem and attachment store with a scripted subprocess service standing
 * in for ffprobe/ffmpeg: the arguments of the search for picture changes, the
 * frames each shot gets, what the envelope and the value say of it, and the
 * budget a deployment sets for the search. `video-programs.spec.ts` covers a
 * search that does not reach the end of the range, and `video-shots.spec.ts`
 * the pure placement.
 */

import { describe, expect, it, vi } from 'vitest'
import { RUN_CODE_NAME } from '@neo/tools'
import type * as ToolFs from '@neo/tool-fs'
import { VIDEO_LISTED_CUTS, VIDEO_MAX_CUT_SEARCH_SECONDS, VIDEO_MAX_PIXELS } from '../src/read-video.ts'
import type { VideoReadValue } from '../src/read-video.ts'
import {
  agentOn, call, clip, clipWith, CONFINED, cutsAt, FakeRuntime, FakeSubprocess, framesFollow, grabbedAt, isCutSearch, isGrab, isListing,
  PER_SHOT, readVideo, scenes, searches, setup, STEADY, testToolSignal, text, useVideoWorkspace,
} from './read-video-kit.ts'
import type { ScriptedCut } from './read-video-kit.ts'

useVideoWorkspace()

describe('where the frames of a read are placed', () => {
  /** The structured value of a read, as a program in Code Mode receives it. */
  async function valueOf(args: object, toolFs: ToolFs.Config = {}, cuts: readonly ScriptedCut[] | FakeSubprocess['handler'] = []) {
    const { ctx, subprocess } = await setup({ toolMode: 'code', toolFs })
    // A search that stops is logged; the log is not what these tests look at.
    vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    subprocess.handler = typeof cuts === 'function' ? cuts : cutsAt(cuts)
    const runtime = ctx.codeRuntime as FakeRuntime
    runtime.behavior = async request => ({ logs: [], value: await request.bindings[0]!.functions.read_video!(args) })
    const result = await call(ctx, RUN_CODE_NAME, { code: 'return await tools.read_video(args)', description: 'Watch a clip' }, agentOn('vision-model'))
    expect(result.isError).toBe(false)
    return JSON.parse(text(result).slice(text(result).indexOf('{'))) as Partial<VideoReadValue>
  }

  it('looks for picture changes over the range before it lists the frames, in colour, at a small fixed size and under the same guards', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    const result = await readVideo(ctx, { file_path: 'clip.mp4', start: 20, end: 30, frames: 2 })
    expect(result.isError).toBe(false)
    expect(subprocess.spawns.map(spec => [isCutSearch(spec), isListing(spec), isGrab(spec)].indexOf(true))).toEqual([-1, 0, 1, 2, 2])
    const search = subprocess.spawns.find(isCutSearch)!
    expect([...search.argv]).toEqual([
      ...CONFINED, '/usr/bin/ffmpeg', '-nostdin', '-filter_threads', '1',
      '-hide_banner', '-v', 'error', '-protocol_whitelist', 'file', '-max_pixels', String(VIDEO_MAX_PIXELS), '-threads', '2',
      '-enable_drefs', '0', '-use_absolute_path', '0', '-f', 'mov',
      '-skip_frame', 'noref', '-ss', '20.000000', '-t', '10.000000', '-i', `file:${path}`,
      '-map', '0:v:0', '-an', '-sn', '-dn',
      '-vf', 'scale=160:160,format=rgb24,select=\'gte(scene,0.1)\',metadata=print:key=lavfi.scene_score:file=-',
      '-f', 'null', '-',
    ])
    expect(search.stdio).toEqual({ stdin: 'ignore', stdout: 'pipe', stderr: { maxBytes: 4 * 1024 } })
    // A signal of the search's own: it ends with the call, and at the time the search is given.
    expect(search.signal).toBeInstanceOf(AbortSignal)
    expect(search.signal).not.toBe(testToolSignal)
    expect(search.signal?.aborted).toBe(false)
  })

  it('puts a frame in every shot, and the frames left over in the longer shots', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    // Four shots in the minute: 6 s, 1 s, 13 s and 40 s.
    subprocess.handler = cutsAt([[6, 0.6], [7, 0.7], [20, 0.5]])
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 5 })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain([
      'h264 video, 640x360 px, 25 fps, 60 s, no audio track',
      `Picture changes found at 6 s, 7 s, 20 s (3 in all); ${PER_SHOT}`,
      framesFollow(5),
      '1. 3 s',
      '2. 6.5 s',
      '3. 13.5 s',
      '4. 30 s',
      '5. 50 s',
      '</content>',
    ].join('\n'))
    // Evenly spaced, the five frames would be at 6, 18, 30, 42 and 54 s, and none in the second shot.
    expect(grabbedAt(subprocess)).toEqual(['3.000000', '6.480000', '13.480000', '30.000000', '50.000000'])
  })

  it('counts the changes from the start of the range, and takes no shot from one at its very start or end', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    // The search prints its times from where it began: 0.2 s, 5 s and 19.7 s into a range that starts at 20 s.
    subprocess.handler = cutsAt([[0.2, 0.9], [5, 0.4], [19.7, 0.9]])
    const result = await readVideo(ctx, { file_path: 'clip.mp4', start: 20, end: 40, frames: 2 })
    expect(text(result)).toContain(`Picture change found at 25 s; ${PER_SHOT}\n${framesFollow(2)}\n1. 22.5 s\n2. 32.5 s\n</content>`)
  })

  it('follows the strongest changes when the range holds more shots than frames', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = cutsAt([[10, 0.3], [20, 0.9], [30, 0.4], [40, 0.8], [50, 0.2]])
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 3 })
    expect(text(result)).toContain([
      'Picture changes found at 10 s, 20 s, 30 s, 40 s, 50 s (5 in all); with more shots than frames, the frames follow the strongest changes and some shots have none.',
      framesFollow(3),
      '1. 10 s',
      '2. 30 s',
      '3. 50 s',
    ].join('\n'))
  })

  it('decides that there are more shots than frames by the frames asked for, not by those that decoded', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    // Three shots and four frames asked for; the frame of the last shot gives no picture.
    const run = cutsAt([[20, 0.9], [40, 0.8]])
    subprocess.handler = spec => (isGrab(spec) && spec.argv.includes('50.000000') ? { stdout: [] } : run(spec))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 4 })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain(`Picture changes found at 20 s, 40 s (2 in all); ${PER_SHOT}\n${framesFollow(3)}\n1. 5 s\n2. 15 s\n3. 30 s\n</content>`)
    // Asked for as many frames as there are changes, the read has one shot too many, and a program is told.
    const few = await valueOf({ file_path: 'clip.mp4', frames: 2 }, {}, [[20, 0.9], [40, 0.8]])
    expect(few).toMatchObject({ cuts: [20, 40], hasMoreShotsThanFrames: true })
    expect(await valueOf({ file_path: 'clip.mp4', frames: 3 }, {}, [[20, 0.9], [40, 0.8]])).not.toHaveProperty('hasMoreShotsThanFrames')
  })

  it('gives a program the changes it found, and of a range with many the strongest and how many there are', async () => {
    await clip()
    expect(await valueOf({ file_path: 'clip.mp4', frames: 5 }, {}, [[6, 0.6], [7, 0.7], [20, 0.5]])).toMatchObject({ cuts: [6, 7, 20] })
    expect(await valueOf({ file_path: 'clip.mp4', frames: 5 }, {}, [[6, 0.6]])).not.toHaveProperty('cutCount')
    expect(await valueOf({ file_path: 'clip.mp4', frames: 5 })).toMatchObject({ cuts: [] })

    // A change every second from 5 s to 49 s, five of them weaker than the rest.
    const weak = new Set([5, 15, 25, 35, 45])
    const many = Array.from({ length: VIDEO_LISTED_CUTS + 5 }, (_, index): ScriptedCut => [index + 5, weak.has(index + 5) ? 0.2 : 0.5])
    const value = await valueOf({ file_path: 'clip.mp4', frames: 2 }, {}, many)
    expect(value.cutCount).toBe(VIDEO_LISTED_CUTS + 5)
    expect(value.cuts).toEqual(many.map(([at]) => at).filter(at => !weak.has(at)))

    const { ctx, subprocess } = await setup()
    subprocess.handler = cutsAt(many)
    const told = text(await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }))
    expect(told).toContain('Picture changes found at 6 s, 7 s, 8 s, ')
    expect(told).toContain(', 48 s, 49 s (the 40 strongest of 45); with more shots than frames, ')
    expect(told).not.toContain(' 15 s,')
  })

  it('tells a program that the search stopped before the end of the range, with what it had found', async () => {
    await clip()
    const stopped = searches({ stdout: [scenes([[6, 0.6]])], exitCode: 187 })
    expect(await valueOf({ file_path: 'clip.mp4', frames: 2 }, {}, stopped)).toMatchObject({ cuts: [6], isCutSearchComplete: false })
    expect(await valueOf({ file_path: 'clip.mp4', frames: 2 }, {}, [[6, 0.6]])).not.toHaveProperty('isCutSearchComplete')
  })

  it('counts every change of a range that holds more of them than a read keeps', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    // Seven minutes, with a change every 0.6 s for six of them: 600 changes, where a read keeps 512.
    const probe = JSON.stringify({
      streams: [{ codec_name: 'h264', codec_type: 'video', width: 640, height: 360, avg_frame_rate: '25/1' }],
      format: { start_time: '0.000000', duration: '420.000000' },
    })
    const healthy = clipWith(Array.from({ length: 420 }, (_, second) => second), 0, probe)
    const many = Array.from({ length: 600 }, (_, index): ScriptedCut => [1 + index * 0.6, 0.5])
    subprocess.handler = spec => (isCutSearch(spec) ? { stdout: [scenes(many)] } : healthy(spec))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain(' (the 40 strongest of 600); with more shots than frames, ')
  })

  it('leaves a range longer than the budget allows for the video evenly spaced, and says how long a range it searches', async () => {
    await clip()
    // Ten seconds of 1280x720 at 30 frames a second are 48 of this 640x360 clip at 25.
    const toolFs = { videoCutSearchSeconds: 10 }
    const { ctx, subprocess } = await setup({ toolFs })
    subprocess.handler = cutsAt([[6, 0.6]])
    const whole = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(whole.isError).toBe(false)
    expect(text(whole)).toContain([
      'h264 video, 640x360 px, 25 fps, 60 s, no audio track',
      'Picture changes were not looked for, so frames are evenly spaced: the range is longer than the 48 s searched in this video. '
      + 'Over a range that short, frames follow the picture changes.',
      framesFollow(2),
      '1. 15 s',
      '2. 45 s',
    ].join('\n'))
    expect(subprocess.spawns.filter(isCutSearch)).toEqual([])
    expect(await valueOf({ file_path: 'clip.mp4', frames: 2 }, toolFs)).toEqual(expect.objectContaining({ cutSearchLimitSeconds: 48 }))
    expect(await valueOf({ file_path: 'clip.mp4', frames: 2 }, toolFs)).not.toHaveProperty('cuts')

    // One second of budget is 4.8 s of this clip: still a range that can be searched.
    const brief = await setup({ toolFs: { videoCutSearchSeconds: 1 } })
    expect(text(await readVideo(brief.ctx, { file_path: 'clip.mp4', frames: 2 })))
      .toContain('longer than the 4.8 s searched in this video. Over a range that short, frames follow the picture changes.\n')
    // One second of budget is 0.055 s of 3840x2160 at 60 frames a second, and no range that short is ever searched.
    const large = JSON.stringify({
      streams: [{ codec_name: 'h264', codec_type: 'video', width: 3840, height: 2160, avg_frame_rate: '60/1' }],
      format: { start_time: '0.000000', duration: '60.000000' },
    })
    brief.subprocess.handler = clipWith(STEADY, 0, large)
    expect(text(await readVideo(brief.ctx, { file_path: 'clip.mp4', frames: 2 })))
      .toContain(`longer than the 0.055 s searched in this video.\n${framesFollow(2)}\n`)

    // A range of that length is searched, a fraction of a second over it included.
    for (const [end, isSearched] of [[48, true], [48.9, true], [49, false]] as const) {
      subprocess.spawns = []
      const narrowed = await readVideo(ctx, { file_path: 'clip.mp4', end, frames: 2 })
      expect(text(narrowed).includes('Picture change found at 6 s;')).toBe(isSearched)
      expect(subprocess.spawns.filter(isCutSearch)).toHaveLength(isSearched ? 1 : 0)
    }
  })

  it('looks for no change when there is one frame to place, or less than a second to place them in', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    for (const args of [{ frames: 1 }, { start: 10, end: 10.9, frames: 4 }, { start: 10, end: 10 }]) {
      const result = await readVideo(ctx, { file_path: 'clip.mp4', ...args })
      expect(result.isError).toBe(false)
      expect(text(result)).toMatch(/no audio track\n\d+ frames? follows? as/)
    }
    expect(subprocess.spawns.filter(isCutSearch)).toEqual([])
    // One second is enough.
    await readVideo(ctx, { file_path: 'clip.mp4', start: 10, end: 11, frames: 4 })
    expect(subprocess.spawns.filter(isCutSearch)).toHaveLength(1)
  })

  it('never looks for changes in a deployment that set the budget to zero, and does not offer to', async () => {
    await clip()
    const { ctx, subprocess } = await setup({ toolFs: { videoCutSearchSeconds: 0 } })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(text(result)).toContain(`no audio track\n${framesFollow(2)}\n1. 15 s\n2. 45 s\n</content>`)
    expect(subprocess.spawns.filter(isCutSearch)).toEqual([])
    expect(ctx.tools.get('read_video')?.description).toContain('returns frames sampled evenly across it, or across a time range, as images, each with its time in seconds in a band above the picture, with a numbered list of those times, plus its duration and size. Audio is not included.')
    expect(await valueOf({ file_path: 'clip.mp4', frames: 2 }, { videoCutSearchSeconds: 0 })).not.toHaveProperty('cutSearchLimitSeconds')

    const searching = await setup()
    expect(searching.ctx.tools.get('read_video')?.description).toContain(
      'returns frames from across it, or across a time range, as images, each with its time in seconds in a band above the picture, with a numbered list of those times, plus its duration and size. '
      + 'Frames follow the changes of picture where the range is short enough to look for them, and are evenly spaced otherwise; each read says which. '
      + 'Audio is not included.',
    )
  })

  it.each([-1, 1.5, Number.NaN])('refuses a search budget of %s when the plugin loads', async (videoCutSearchSeconds) => {
    await expect(setup({ toolFs: { videoCutSearchSeconds } })).rejects.toThrow('tool-fs: videoCutSearchSeconds must be a non-negative integer')
  })

  it('refuses a search budget of more than an hour when the plugin loads, and takes one of an hour', async () => {
    await expect(setup({ toolFs: { videoCutSearchSeconds: VIDEO_MAX_CUT_SEARCH_SECONDS + 1 } }))
      .rejects.toThrow('tool-fs: videoCutSearchSeconds must be at most 3600')
    const { ctx } = await setup({ toolFs: { videoCutSearchSeconds: VIDEO_MAX_CUT_SEARCH_SECONDS } })
    expect(ctx.tools.get('read_video')).toBeDefined()
  })
})
