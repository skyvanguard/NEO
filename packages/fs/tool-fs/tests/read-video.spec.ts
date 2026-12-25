/**
 * The `read_video` tool over the REAL local filesystem and attachment store,
 * with a scripted subprocess service standing in for ffprobe/ffmpeg: argument
 * validation, the gates that run before any process, the exact argv handed to
 * both programs, where the frames of a read are placed, which frame answers
 * for each sampled instant, and how the tool registers.
 * `video-programs.spec.ts` covers what the programs can do wrong, and
 * `video-frames.spec.ts`, `video-shots.spec.ts` and `time-label.spec.ts` the
 * pure helpers.
 */

import { describe, expect, it, vi } from 'vitest'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@neo/cordis'
import { CallId } from '@neo/llm'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime, { RUN_CODE_NAME } from '@neo/tools'
import LocalFileSystem from '@neo/fs-local'
import LocalAttachmentStore from '@neo/attachment-local'
import { AttachmentId, AttachmentStore } from '@neo/attachment'
import type { ImageAttachmentLimits, ImageAttachmentRef, SaveImageAttachment, StoredImageAttachment } from '@neo/attachment'
import * as ToolFs from '@neo/tool-fs'
import {
  applyReadVideoTool,
  formatVideoReadOutput,
  videoDemuxerForPath,
  VIDEO_DEFAULT_CUT_SEARCH_SECONDS,
  VIDEO_DEFAULT_FRAMES,
  VIDEO_DEFAULT_WIDTH,
  VIDEO_LISTED_CUTS,
  VIDEO_MAX_CUT_SEARCH_SECONDS,
  VIDEO_MAX_FRAMES,
  VIDEO_MAX_PIXELS,
  VIDEO_TIMEOUT_MS,
} from '../src/read-video.ts'
import type { VideoReadValue } from '../src/read-video.ts'
import { timeLabel } from '../src/time-label.ts'
import { VIDEO_MAX_SECONDS } from '../src/video-programs.ts'
import {
  agentOn, call, clip, clipWith, CONFINED, cutsAt, FakeRuntime, FakeSubprocess, grabbedAt, grabs, homeDir, isCutSearch, isGrab, isListing,
  JPEG_16X16, PROBE_JSON, PROBED, readVideo, scenes, searches, setup, STEADY, testToolSignal, text, useVideoWorkspace, workDir,
} from './read-video-kit.ts'
import type { ScriptedCut } from './read-video-kit.ts'

useVideoWorkspace()

/** How the envelope announces one frame. */
const ONE_FRAME = '1 frame follows as an image, with its time in seconds in a band above the picture:'

/** How the envelope announces several frames. */
function framesFollow(count: number): string {
  return `${count} frames follow as images, in this order, each with its time in seconds in a band above the picture:`
}

/** What the envelope says of a range that was searched and holds no picture change. */
const NO_CHANGE = 'No abrupt picture change was found away from the ends of the range; frames are evenly spaced.'

/** What the envelope says of frames that each got a shot. */
const PER_SHOT = 'frames are placed one per shot, more in the longer shots.'

describe('videoDemuxerForPath', () => {
  it('fixes one container parser per extension, case-insensitively, and rejects everything else', () => {
    expect(videoDemuxerForPath('a.mp4')).toBe('mov')
    expect(videoDemuxerForPath('a.M4V')).toBe('mov')
    expect(videoDemuxerForPath('dir/b.mov')).toBe('mov')
    expect(videoDemuxerForPath('c.mkv')).toBe('matroska')
    expect(videoDemuxerForPath('c.WebM')).toBe('matroska')
    expect(videoDemuxerForPath('d.avi')).toBe('avi')
    expect(videoDemuxerForPath('playlist.m3u8')).toBeUndefined()
    expect(videoDemuxerForPath('stream.ts')).toBeUndefined()
    expect(videoDemuxerForPath('mp4')).toBeUndefined()
  })
})

describe('formatVideoReadOutput', () => {
  it('lists when each frame was on screen, in the order the images follow', () => {
    expect(formatVideoReadOutput('/w/clip.mp4', { ...PROBED, hasAudio: true }, [{ atSeconds: 7.5 }, { atSeconds: 22.5, untilSeconds: 52.5 }]))
      .toBe([
        '<path>/w/clip.mp4</path>',
        '<type>video</type>',
        '<content>',
        'h264 video, 640x360 px, 25 fps, 60 s, with an audio track (not included)',
        framesFollow(2),
        '1. 7.5 s',
        '2. 22.5 s to 52.5 s (unchanged)',
        '</content>',
      ].join('\n'))
  })

  it('says so ahead of the frames when the file was not read cleanly', () => {
    const caution = { complaint: 'File ended prematurely', lastFrameSeconds: 17.96 }
    expect(formatVideoReadOutput('clip.mkv', PROBED, [{ atSeconds: 7.5 }, { atSeconds: 22.5, untilSeconds: 52.5 }], { caution, cuts: [] }))
      .toContain([
        'h264 video, 640x360 px, 25 fps, 60 s, no audio track',
        'Warning: the file was not read cleanly (File ended prematurely); it may be incomplete. Its last readable frame is at 17.96 s, '
        + 'and whatever is listed past that time is that frame again, not what the video held then.',
        NO_CHANGE,
        framesFollow(2),
      ].join('\n'))
  })

  it('words a single frame and a video without frame rate or audio', () => {
    expect(formatVideoReadOutput('clip.mkv', { durationSeconds: 1.2346, width: 320, height: 240, codec: 'vp9', hasAudio: false }, [{ atSeconds: 0.617 }]))
      .toBe(`<path>clip.mkv</path>\n<type>video</type>\n<content>\nvp9 video, 320x240 px, 1.235 s, no audio track\n${ONE_FRAME}\n1. 0.617 s\n</content>`)
  })

  it('says where the picture changes and how the frames follow it', () => {
    const frames = [{ atSeconds: 3 }, { atSeconds: 6.5 }, { atSeconds: 11.5 }, { atSeconds: 40 }]
    const said = (findings: Parameters<typeof formatVideoReadOutput>[3], shown = frames) =>
      formatVideoReadOutput('clip.mp4', PROBED, shown, findings).split('\n').slice(3, -shown.length - 1)
    expect(said({ cuts: [6, 7, 16.8] })).toEqual([
      'h264 video, 640x360 px, 25 fps, 60 s, no audio track',
      `Picture changes found at 6 s, 7 s, 16.8 s (3 in all); ${PER_SHOT}`,
      framesFollow(4),
    ])
    expect(said({ cuts: [6] })[1]).toBe(`Picture change found at 6 s; ${PER_SHOT}`)
    expect(said({ cuts: [] })[1]).toBe(NO_CHANGE)
    // Four frames cannot show five shots. The read says so of the frames it was asked for.
    expect(said({ cuts: [6, 7, 16.8, 30], hasMoreShotsThanFrames: true })[1])
      .toBe('Picture changes found at 6 s, 7 s, 16.8 s, 30 s (4 in all); with more shots than frames, the frames follow the strongest changes and some shots have none.')
    // Four frames asked for, three shots, and one frame that did not decode: every shot was still given a frame.
    expect(said({ cuts: [6, 7] }, frames.slice(0, 3))[1]).toBe(`Picture changes found at 6 s, 7 s (2 in all); ${PER_SHOT}`)
    // A range with more changes than a result lists names how many there are.
    expect(said({ cuts: [6, 7], cutCount: 87, hasMoreShotsThanFrames: true })[1])
      .toBe('Picture changes found at 6 s, 7 s (the 2 strongest of 87); with more shots than frames, the frames follow the strongest changes and some shots have none.')
  })

  it('says how a search that stopped before the end of the range left the frames, and what it had found', () => {
    const said = (findings: Parameters<typeof formatVideoReadOutput>[3]) =>
      formatVideoReadOutput('clip.mp4', PROBED, [{ atSeconds: 15 }, { atSeconds: 45 }], findings).split('\n')[4]
    const stopped = 'The search for picture changes stopped before the end of the range, so frames are evenly spaced.'
    expect(said({ cuts: [], isCutSearchComplete: false })).toBe(stopped)
    expect(said({ cuts: [6, 7], isCutSearchComplete: false })).toBe(`${stopped} Found before it stopped: 6 s, 7 s.`)
    expect(said({ cuts: [6, 7], cutCount: 87, isCutSearchComplete: false })).toBe(`${stopped} Found before it stopped: 6 s, 7 s (the 2 strongest of 87).`)
  })

  it('says so when the range was too long to look for picture changes, and nothing when there was nothing to look for', () => {
    const lines = (findings: Parameters<typeof formatVideoReadOutput>[3]) =>
      formatVideoReadOutput('clip.mp4', PROBED, [{ atSeconds: 150 }, { atSeconds: 450 }], findings).split('\n')
    expect(lines({ cutSearchLimitSeconds: 133.333 })[4]).toBe(
      'Picture changes were not looked for, so frames are evenly spaced: the range is longer than the 133.333 s searched in this video. '
      + 'Over a range that short, frames follow the picture changes.',
    )
    expect(lines({ cutSearchLimitSeconds: 1 })[4]).toMatch(/longer than the 1 s searched in this video\. Over a range that short, /)
    // No range under a second is searched, so a limit under a second is not something to narrow the range to.
    expect(lines({ cutSearchLimitSeconds: 0.999 })[4])
      .toBe('Picture changes were not looked for, so frames are evenly spaced: the range is longer than the 0.999 s searched in this video.')
    expect(lines({})[4]).toBe(framesFollow(2))
  })
})

describe('read_video happy path', () => {
  it('probes the file, grabs evenly spread frames and renders the envelope ahead of the images', async () => {
    const path = await clip()
    const { ctx } = await setup()
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 3 })

    expect(result.isError).toBe(false)
    expect(result.content.map(block => block.type)).toEqual(['text', 'image', 'image', 'image'])
    expect(text(result)).toBe(formatVideoReadOutput(path, PROBED, [{ atSeconds: 10 }, { atSeconds: 30 }, { atSeconds: 50 }], { cuts: [] }))
    expect(text(result)).toContain(`no audio track\n${NO_CHANGE}\n${framesFollow(3)}\n1. 10 s\n`)
    const images = result.content.slice(1) as unknown as { attachment: ImageAttachmentRef }[]
    expect(images[0]?.attachment).toMatchObject({ mediaType: 'image/jpeg', width: 16, height: 16, bytes: JPEG_16X16.length, name: 'clip.mp4 at 10 s.jpg' })
    expect(images[2]?.attachment.name).toBe('clip.mp4 at 50 s.jpg')

    // The committed frame reads back verbatim through the store.
    const stored = await ctx.attachments.readImage(images[0]!.attachment)
    expect(Buffer.from(stored.data)).toEqual(JPEG_16X16)
  })

  it('hands both programs a memory cap, a fixed parser, local-file access only, a picture-size bound, few threads and no stdin', async () => {
    const path = await clip('take one.MOV')
    const { ctx, subprocess } = await setup({ storeConfig: { maxImagePixels: 5_000_000 } })
    const result = await readVideo(ctx, { file_path: 'take one.MOV', frames: 1, width: 448 })
    expect(result.isError).toBe(false)

    const guards = [
      '-hide_banner', '-v', 'error', '-protocol_whitelist', 'file', '-max_pixels', '5000000', '-threads', '2',
      '-enable_drefs', '0', '-use_absolute_path', '0', '-f', 'mov',
    ]
    expect(subprocess.spawns.map(spec => [...spec.argv])).toEqual([
      [
        ...CONFINED, '/usr/bin/ffprobe', ...guards,
        '-show_entries', 'format=duration,start_time:stream=codec_type,codec_name,width,height,avg_frame_rate,duration:stream_side_data=rotation',
        '-of', 'json', `file:${path}`,
      ],
      [...CONFINED, '/usr/bin/ffprobe', ...guards, '-select_streams', 'v:0', '-show_entries', 'packet=pts_time,dts_time', '-of', 'csv=p=0', `file:${path}`],
      [
        ...CONFINED, '/usr/bin/ffmpeg', '-nostdin', '-filter_threads', '1', ...guards, '-ss', '30.000000', '-i', `file:${path}`,
        '-map', '0:v:0', '-an', '-sn', '-dn', '-frames:v', '1', '-vf', `scale=w='min(448,iw)':h=-2,${timeLabel('30', 448).filters}`,
        '-threads', '1', '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1',
      ],
    ])
    // The time is written above the picture, which is scaled first and not drawn over.
    expect(timeLabel('30', 448).filters).toMatch(/^pad=w='4\*ceil\(max\(iw,32\)\/4\)':h='4\*ceil\(\(ih\+20\)\/4\)':x=0:y=20:color=black,drawbox=/)
    for (const spec of subprocess.spawns) {
      expect(spec.cwd).toBe(workDir())
      expect(spec.stdio.stdin).toBe('ignore')
      expect(spec.signal).toBe(testToolSignal)
      expect(spec.env).toBeUndefined()
    }
    expect(subprocess.spawns.map(spec => spec.stdio.stdout)).toEqual([{ maxBytes: 64 * 1024 }, 'pipe', 'pipe'])
    // Every pipe was read to its end.
    expect(subprocess.drained).toBe(2)
  })

  it('runs the programs without the memory cap on a host that has no prlimit', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.missing.add('prlimit')
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    expect(result.isError).toBe(false)
    expect(subprocess.spawns.map(spec => spec.argv[0])).toEqual(['/usr/bin/ffprobe', '/usr/bin/ffprobe', '/usr/bin/ffmpeg'])
  })

  it('defaults to eight frames of the default width over the whole video', async () => {
    await clip('clip.webm')
    const { ctx, subprocess } = await setup()
    const result = await readVideo(ctx, { file_path: 'clip.webm' })
    expect(result.isError).toBe(false)
    expect(grabbedAt(subprocess)).toHaveLength(VIDEO_DEFAULT_FRAMES)
    // The instant sampled is 3.75 s; the frame on screen then started at 3.72 s.
    expect(grabbedAt(subprocess)[0]).toBe('3.720000')
    expect(text(result)).toContain(`${framesFollow(8)}\n1. 3.75 s\n2. 11.25 s\n`)
    const grab = subprocess.spawns.find(isGrab)!.argv
    expect(grab[grab.indexOf('-f') + 1]).toBe('matroska')
    // The switches that only the QuickTime parser knows are not handed to another parser.
    expect(grab).not.toContain('-enable_drefs')
    // The deployment accepts larger still images than a video frame may be.
    expect(ctx.attachments.imageLimits.maxImagePixels).toBeGreaterThan(VIDEO_MAX_PIXELS)
    expect(grab[grab.indexOf('-max_pixels') + 1]).toBe(String(VIDEO_MAX_PIXELS))
    // The video is narrower than the default width, so it is not enlarged and the digits are sized for the video.
    expect(VIDEO_DEFAULT_WIDTH).toBeGreaterThan(640)
    expect(grab[grab.indexOf('-vf') + 1]).toBe(`scale=w='min(640,iw)':h=-2,${timeLabel('3.75', 640).filters}`)
    // Every frame carries its own instant.
    const last = subprocess.spawns.findLast(isGrab)!.argv
    expect(last[last.indexOf('-vf') + 1]).toBe(`scale=w='min(640,iw)':h=-2,${timeLabel('56.25', 640).filters}`)
  })

  it('narrows a frame by the least it takes for the picture and its band to fit a JPEG and the deployment', async () => {
    await clip()
    const probeOf = (width: number, height: number) => JSON.stringify({
      streams: [{ codec_name: 'h264', codec_type: 'video', width, height, avg_frame_rate: '25/1' }],
      format: { start_time: '0.000000', duration: '60.000000' },
    })
    const filtersOf = (subprocess: FakeSubprocess) => {
      const grab = subprocess.spawns.find(isGrab)!.argv
      return grab[grab.indexOf('-vf') + 1]
    }
    // A picture with every pixel this deployment accepts in an image: its band would put the image over.
    const strict = await setup({ storeConfig: { maxImagePixels: 1920 * 1080 } })
    strict.subprocess.handler = clipWith(STEADY, 0, probeOf(1920, 1080))
    expect((await readVideo(strict.ctx, { file_path: 'clip.mp4', frames: 1, width: 1920 })).isError).toBe(false)
    expect(filtersOf(strict.subprocess)).toBe(`scale=w='min(1868,iw)':h=-2,${timeLabel('30', 1868).filters}`)
    // The same picture where it has room is not narrowed.
    const roomy = await setup()
    roomy.subprocess.handler = clipWith(STEADY, 0, probeOf(1920, 1080))
    await readVideo(roomy.ctx, { file_path: 'clip.mp4', frames: 1, width: 1920 })
    expect(filtersOf(roomy.subprocess)).toBe(`scale=w='min(1920,iw)':h=-2,${timeLabel('30', 1920).filters}`)
    // A picture as tall as a JPEG can be: the band has no row left above it.
    roomy.subprocess.spawns = []
    roomy.subprocess.handler = clipWith(STEADY, 0, probeOf(16, 65500))
    expect((await readVideo(roomy.ctx, { file_path: 'clip.mp4', frames: 1 })).isError).toBe(false)
    expect(filtersOf(roomy.subprocess)).toBe(`scale=w='min(15,iw)':h=-2,${timeLabel('30', 15).filters}`)
  })

  it('samples a time range, clamps its end to the video and takes one frame at an instant', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    await readVideo(ctx, { file_path: 'clip.mp4', start: 20, end: 30, frames: 2 })
    expect(grabbedAt(subprocess)).toEqual(['22.480000', '27.480000'])

    subprocess.spawns = []
    await readVideo(ctx, { file_path: 'clip.mp4', start: 50, end: 500, frames: 2 })
    expect(grabbedAt(subprocess)).toEqual(['52.480000', '57.480000'])

    subprocess.spawns = []
    const instant = await readVideo(ctx, { file_path: 'clip.mp4', start: 12.3456, end: 12.3456 })
    expect(grabbedAt(subprocess)).toEqual(['12.320000'])
    expect(text(instant)).toContain(`${ONE_FRAME}\n1. 12.346 s\n</content>`)
    // The frame says the instant asked for, as the list does, not the timestamp of the frame that answers for it.
    const grab = subprocess.spawns.find(isGrab)!.argv
    expect(grab[grab.indexOf('-vf') + 1]).toContain(timeLabel('12.346', 640).filters)
  })

  it('runs in the process directory when the session names none, and reassembles a frame split across chunks', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    const halves = [JPEG_16X16.subarray(0, 100), JPEG_16X16.subarray(100)]
    subprocess.handler = grabs({ stdout: halves })
    const result = await readVideo(ctx, { file_path: path, frames: 1 }, agentOn('vision-model', {}))
    expect(result.isError).toBe(false)
    expect(subprocess.spawns[0]?.cwd).toBe(process.cwd())
    expect((result.content[1] as unknown as { attachment: ImageAttachmentRef }).attachment.bytes).toBe(JPEG_16X16.length)
  })

  it('leaves out a frame the decoder gives no picture for and keeps the others', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = grabs(spec => (spec.argv.includes('50.000000') ? { stdout: [] } : { stdout: [JPEG_16X16] }))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 3 })
    expect(result.isError).toBe(false)
    expect(result.content.map(block => block.type)).toEqual(['text', 'image', 'image'])
    expect(text(result)).toContain(`${framesFollow(2)}\n1. 10 s\n2. 30 s\n</content>`)
  })

  it('returns the frame on screen at each instant of a recording that only stores a frame when the picture changes', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    // One minute holding three pictures: from 0 s, from 2 s and from 12 s.
    subprocess.handler = clipWith([0, 12, 2])
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 6 })
    expect(result.isError).toBe(false)
    // Seeking to 5 s itself would return the 12 s picture, and nothing at all from 15 s on.
    expect(grabbedAt(subprocess)).toEqual(['2.000000', '12.000000'])
    expect(text(result)).toContain(`${framesFollow(2)}\n1. 5 s\n2. 15 s to 55 s (unchanged)\n</content>`)
    const images = result.content.slice(1) as unknown as { attachment: ImageAttachmentRef }[]
    expect(images.map(image => image.attachment.name)).toEqual(['clip.mp4 at 5 s.jpg', 'clip.mp4 at 15 s.jpg'])

    // The single frame of a range with no length is the one on screen then, even past the last change.
    subprocess.spawns = []
    const instant = await readVideo(ctx, { file_path: 'clip.mp4', start: 59.5, end: 59.5 })
    expect(instant.isError).toBe(false)
    expect(grabbedAt(subprocess)).toEqual(['12.000000'])
  })

  it('counts frame times from where the container starts its clock', async () => {
    await clip('clip.mkv')
    await clip('clip.mp4')
    const { ctx, subprocess } = await setup()
    const probing = (format: object) => JSON.stringify({ ...JSON.parse(PROBE_JSON) as object, format })
    // A minute of video on a clock that starts at 100 s: Matroska states where it ends, MP4 how long it runs.
    for (const [name, duration] of [['clip.mkv', '160.000000'], ['clip.mp4', '60.000000']] as const) {
      subprocess.spawns = []
      subprocess.handler = clipWith(STEADY, 100, probing({ start_time: '100.000000', duration }))
      const result = await readVideo(ctx, { file_path: name, frames: 2 })
      expect(result.isError).toBe(false)
      expect(grabbedAt(subprocess)).toEqual(['15.000000', '45.000000'])
      expect(text(result)).toContain(`25 fps, 60 s, no audio track\n${NO_CHANGE}\n${framesFollow(2)}\n1. 15 s\n2. 45 s\n</content>`)
      // The stated duration was enough: the frames were listed once.
      expect(subprocess.spawns.filter(isListing)).toHaveLength(1)
    }
  })

  it('takes the length of a video that states none from its frames', async () => {
    await clip('clip.webm')
    const { ctx, subprocess } = await setup()
    const unstated = (stream: object) => JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'vp8', width: 640, height: 360, ...stream }], format: { start_time: '0.000000' } })
    // Four seconds at 25 frames a second: the last frame appears at 3.96 s and stays for one interval.
    subprocess.handler = clipWith(STEADY.slice(0, 100), 0, unstated({ avg_frame_rate: '25/1' }))
    const result = await readVideo(ctx, { file_path: 'clip.webm', frames: 2 })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain(`vp8 video, 640x360 px, 25 fps, 4 s, no audio track\n${NO_CHANGE}\n${framesFollow(2)}\n1. 1 s\n2. 3 s\n</content>`)
    expect(grabbedAt(subprocess)).toEqual(['1.000000', '3.000000'])
    expect(subprocess.spawns.filter(isListing)).toHaveLength(2)

    // Without a frame rate the last frame counts for an instant, so it can still be asked for.
    subprocess.handler = clipWith([0, 2.5, 1], 0, unstated({}))
    const unrated = await readVideo(ctx, { file_path: 'clip.webm', frames: 1 })
    expect(text(unrated)).toContain(`vp8 video, 640x360 px, 2.501 s, no audio track\n${ONE_FRAME}\n`)
    subprocess.spawns = []
    const last = await readVideo(ctx, { file_path: 'clip.webm', start: 2.5, end: 2.5 })
    expect(last.isError).toBe(false)
    expect(grabbedAt(subprocess)).toEqual(['2.500000'])

    // A single picture that states neither a duration nor a rate is still a video of one frame.
    subprocess.spawns = []
    subprocess.handler = clipWith([0], 0, unstated({}))
    const still = await readVideo(ctx, { file_path: 'clip.webm' })
    expect(still.isError).toBe(false)
    expect(grabbedAt(subprocess)).toEqual(['0.000000'])
    // A millisecond has no room for a change of picture, so none is looked for.
    expect(text(still)).toContain(`no audio track\n${ONE_FRAME}\n1. 0 s to 0.001 s (unchanged)\n</content>`)
    expect(subprocess.spawns.filter(isCutSearch)).toEqual([])
  })

  it('subtracts the start of the clock from the end a Matroska file states, and measures when that leaves nothing', async () => {
    await clip('clip.mkv')
    const { ctx, subprocess } = await setup()
    const probing = (format: object) => JSON.stringify({ ...JSON.parse(PROBE_JSON) as object, format })
    // A clock that starts before zero is not added to the length.
    subprocess.handler = clipWith(STEADY, -0.5, probing({ start_time: '-0.500000', duration: '60.000000' }))
    const early = await readVideo(ctx, { file_path: 'clip.mkv', frames: 1 })
    expect(text(early)).toContain('25 fps, 60 s, no audio track')
    expect(subprocess.spawns.filter(isListing)).toHaveLength(1)

    // An end stated at or before the start says nothing about the length: the frames do.
    subprocess.spawns = []
    subprocess.handler = clipWith(STEADY.slice(0, 100), 100, probing({ start_time: '100.000000', duration: '100.000000' }))
    const measured = await readVideo(ctx, { file_path: 'clip.mkv', frames: 1 })
    expect(text(measured)).toContain('25 fps, 4 s, no audio track')
    expect(subprocess.spawns.filter(isListing)).toHaveLength(2)
  })

  it('does not believe a length no video has, so that no instant is ever written with an exponent', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    const stating = (duration: string) => JSON.stringify({
      streams: [{ codec_name: 'h264', codec_type: 'video', width: 640, height: 360, avg_frame_rate: '25/1' }],
      format: { start_time: '0.000000', duration },
    })
    // The file says it runs 1e300 seconds; its four frames say three and a twenty-fifth.
    subprocess.handler = clipWith([0, 1, 2, 3], 0, stating('1e300'))
    const measured = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(measured.isError).toBe(false)
    expect(text(measured)).toContain('25 fps, 3.04 s, no audio track')
    expect(text(measured)).toContain(`${framesFollow(2)}\n1. 0.76 s\n2. 2.28 s\n</content>`)
    const drawn = subprocess.spawns.filter(isGrab).map(spec => spec.argv[spec.argv.indexOf('-vf') + 1])
    expect(drawn).toEqual(['0.76', '2.28'].map(at => `scale=w='min(640,iw)':h=-2,${timeLabel(at, 640).filters}`))
    // A start past any video is past the end of this one.
    const late = await readVideo(ctx, { file_path: 'clip.mp4', start: 1e300 })
    expect(text(late)).toContain(`cannot read "${path}" as a video: start (1e+300 s) is at or past its end (3.04 s)`)

    // The longest length that is believed, and the instant in the middle of it.
    subprocess.handler = clipWith([0, 1, 2, 3], 0, stating(String(VIDEO_MAX_SECONDS)))
    expect(text(await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 }))).toContain(`25 fps, 10000000 s, no audio track\n${ONE_FRAME}\n1. 5000000 s\n`)
    subprocess.handler = clipWith([0, 1, 2, 3], 0, stating(String(VIDEO_MAX_SECONDS + 0.5)))
    expect(text(await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 }))).toContain('25 fps, 3.04 s, no audio track')

    // Frames that themselves run past it give no length either.
    subprocess.handler = clipWith([0, 2 * VIDEO_MAX_SECONDS], 0, stating('1e300'))
    const endless = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    expect(endless.isError).toBe(true)
    expect(text(endless)).toContain(`cannot read "${path}" as a video: its duration could not be determined`)
  })

  it('refuses a video whose length neither the file nor its frames give', async () => {
    const path = await clip('clip.webm')
    const { ctx, subprocess } = await setup()
    const unstated = JSON.stringify({ streams: [{ codec_type: 'video', width: 640, height: 360 }], format: {} })
    // No frame at all, or none at or after the start of the clock.
    for (const frames of [[], [-2, -1]]) {
      subprocess.handler = clipWith(frames, 0, unstated)
      const result = await readVideo(ctx, { file_path: 'clip.webm' })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain(`cannot read "${path}" as a video: its duration could not be determined`)
      expect(grabbedAt(subprocess)).toEqual([])
    }
  })

  it('warns when the frames were listed with complaints, as those of a file cut short are', async () => {
    await clip('clip.mkv')
    const { ctx, subprocess } = await setup({ toolMode: 'code' })
    // The file still states a minute, but only its first 18 seconds are there.
    // Listed in the order the file stores them, which is not always the order they are shown in.
    const there = [...STEADY.slice(0, 448), STEADY[449] as number, STEADY[448] as number]
    subprocess.handler = (spec) => {
      const run = clipWith(there)(spec)
      return isListing(spec) ? { ...run, stderr: '[matroska,webm @ 0x55ed1662ea00] File ended prematurely\n' } : run
    }
    const runtime = ctx.codeRuntime as FakeRuntime
    runtime.behavior = async (request) => {
      const value = await request.bindings[0]!.functions.read_video!({ file_path: 'clip.mkv', frames: 4 })
      return { logs: [], value }
    }
    const result = await call(ctx, RUN_CODE_NAME, { code: 'return await tools.read_video({ file_path: "clip.mkv", frames: 4 })', description: 'Watch a cut clip' }, agentOn('vision-model'))
    expect(result.isError).toBe(false)
    // A program gets the complaint as a value, and the model reads it ahead of the frames.
    expect(text(result)).toContain('"complaint": "[matroska,webm @ 0x55ed1662ea00] File ended prematurely"')
    expect(text(result)).toMatch(/"lastFrameSeconds": 17\.96\b/)
    const forwarded = result.additionalContexts?.[0]?.content
    expect(forwarded?.[0]?.type === 'text' ? forwarded[0].text : '').toContain([
      'Warning: the file was not read cleanly ([matroska,webm @ 0x55ed1662ea00] File ended prematurely); it may be incomplete. Its last readable frame is at 17.96 s, '
      + 'and whatever is listed past that time is that frame again, not what the video held then.',
      NO_CHANGE,
      framesFollow(2),
      '1. 7.5 s',
      '2. 22.5 s to 52.5 s (unchanged)',
    ].join('\n'))
  })

  it('returns no more frames than the deployment accepts images in one message', async () => {
    await clip()
    const { ctx, subprocess } = await setup({ storeConfig: { maxImagesPerMessage: 4 } })
    const byDefault = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(byDefault.isError).toBe(false)
    expect(grabbedAt(subprocess)).toHaveLength(4)

    subprocess.spawns = []
    const asked = await readVideo(ctx, { file_path: 'clip.mp4', frames: 5 })
    expect(asked.isError).toBe(true)
    expect(text(asked)).toContain('frames must be an integer between 1 and 4 (the most images this deployment accepts in one message)')
    expect(subprocess.spawns).toEqual([])
  })

  it('forwards a nested Code Mode read through the outer run_code context', async () => {
    await clip()
    const { ctx } = await setup({ toolMode: 'code' })
    const runtime = ctx.codeRuntime as FakeRuntime
    runtime.behavior = async (request) => {
      const value = await request.bindings[0]!.functions.read_video!({ file_path: 'clip.mp4', frames: 2 })
      return { logs: [], value }
    }
    const result = await call(ctx, RUN_CODE_NAME, {
      code: 'return await tools.read_video({ file_path: "clip.mp4", frames: 2 })',
      description: 'Watch the clip through Code Mode',
    }, agentOn('vision-model'))

    expect(result.isError).toBe(false)
    expect(result.content.every(block => block.type === 'text')).toBe(true)
    expect(text(result)).toMatch(/"atSeconds": 15\b/)
    expect(result.additionalContexts).toHaveLength(1)
    const forwarded = result.additionalContexts?.[0]?.content
    expect(forwarded?.map(block => block.type)).toEqual(['text', 'image', 'image'])
    expect(forwarded?.[0]?.type === 'text' ? forwarded[0].text : '').toContain('<type>video</type>')
  })

  it('omits the display name when the store returns a reference without one', async () => {
    /** Store echoing a nameless reference; deployments may strip names entirely. */
    class NamelessStore extends AttachmentStore {
      readonly imageLimits: ImageAttachmentLimits = Object.freeze({
        maxImageBytes: 1024,
        maxImagesPerMessage: 1,
        maxMessageImageBytes: 1024,
        maxImagePixels: 100,
        mediaTypes: Object.freeze(['image/jpeg'] as const),
      })

      validateImage(_input: SaveImageAttachment): Promise<void> {
        return Promise.resolve()
      }

      async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
        return { attachmentId: AttachmentId('sha256:feed'), mediaType: input.mediaType, bytes: input.data.length, width: 16, height: 16 }
      }

      readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
        throw new Error('unreachable in this test')
      }

      readonly fileLimits = Object.freeze({ maxFileBytes: 0 })
      saveFile(): Promise<never> { return Promise.reject(new Error('unused')) }
      readFile(): Promise<never> { return Promise.reject(new Error('unused')) }
    }
    await clip()
    const { ctx } = await setup({ attachments: false })
    await ctx.plugin(NamelessStore)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    expect(result.isError).toBe(false)
    expect((result.content[1] as unknown as { attachment: ImageAttachmentRef }).attachment.name).toBeUndefined()
  })
})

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
    expect(search.signal).toBe(testToolSignal)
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
      + 'Where the range is short enough to look for changes of picture the frames are placed one per shot, and evenly otherwise. Audio is not included.',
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

describe('argument validation runs before any process', () => {
  it.each([
    [{ file_path: '   ' }, 'file_path must be a non-empty string'],
    [{ file_path: 'notes.txt' }, 'read_video only accepts MP4/M4V/MOV/MKV/WebM/AVI paths'],
    [{ file_path: 'list.m3u8' }, 'read_video only accepts MP4/M4V/MOV/MKV/WebM/AVI paths'],
    [{ file_path: 'clip.mp4', start: -1 }, 'start must be a number of seconds, zero or more'],
    [{ file_path: 'clip.mp4', start: 5, end: 4 }, 'end must be a number of seconds, not less than start'],
    [{ file_path: 'clip.mp4', frames: 2.5 }, '"frames" must be an integer'],
    [{ file_path: 'clip.mp4', width: 640.5 }, '"width" must be an integer'],
    [{ file_path: 'clip.mp4', start: '3' }, '"start"'],
    [{ file_path: 'clip.mp4', frames: 0 }, `frames must be an integer between 1 and ${VIDEO_MAX_FRAMES}`],
    [{ file_path: 'clip.mp4', frames: VIDEO_MAX_FRAMES + 1 }, `frames must be an integer between 1 and ${VIDEO_MAX_FRAMES}`],
    [{ file_path: 'clip.mp4', width: 159 }, 'width must be an integer between 160 and 1920'],
    [{ file_path: 'clip.mp4', width: 1921 }, 'width must be an integer between 160 and 1920'],
  ])('refuses %j', async (args, message) => {
    await clip()
    const { ctx, subprocess } = await setup()
    const result = await readVideo(ctx, args)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(message)
    expect(subprocess.spawns).toEqual([])
  })
})

describe('gates before the file is touched', () => {
  it('is not registered without a subprocess service or without an attachment store', async () => {
    const withoutSubprocess = await setup({ subprocess: false })
    expect(withoutSubprocess.ctx.tools.get('read_video')).toBeUndefined()
    expect(withoutSubprocess.ctx.tools.get('read_image')).toBeDefined()

    const withoutAttachments = await setup({ attachments: false })
    expect(withoutAttachments.ctx.tools.get('read_video')).toBeUndefined()

    const both = await setup()
    expect(both.ctx.tools.schemas().map(schema => schema.name).sort()).toEqual(['attach_file', 'edit', 'list_dir', 'read', 'read_image', 'read_video', 'write'])
  })

  it('defensively refuses execution without an attachment service', async () => {
    await clip()
    const { ctx, subprocess } = await setup({ attachments: false })
    applyReadVideoTool(ctx, { canTranscribe: false, cutSearchSeconds: VIDEO_DEFAULT_CUT_SEARCH_SECONDS })
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('cannot read "clip.mp4" as a video: no attachment service is mounted')
    expect(subprocess.spawns).toEqual([])
  })

  it('refuses when the deployment does not accept JPEG images', async () => {
    /** Store whose deployment accepts PNG only. */
    class PngOnlyStore extends AttachmentStore {
      readonly imageLimits: ImageAttachmentLimits = Object.freeze({
        maxImageBytes: 1024,
        maxImagesPerMessage: 1,
        maxMessageImageBytes: 1024,
        maxImagePixels: 100,
        mediaTypes: Object.freeze(['image/png'] as const),
      })

      validateImage(_input: SaveImageAttachment): Promise<void> {
        throw new Error('unreachable: admission refuses before validation')
      }

      saveImage(_input: SaveImageAttachment): Promise<ImageAttachmentRef> {
        throw new Error('unreachable: admission refuses before save')
      }

      readImage(_ref: ImageAttachmentRef): Promise<StoredImageAttachment> {
        throw new Error('unreachable in this test')
      }

      readonly fileLimits = Object.freeze({ maxFileBytes: 0 })
      saveFile(): Promise<never> { return Promise.reject(new Error('unused')) }
      readFile(): Promise<never> { return Promise.reject(new Error('unused')) }
    }
    await clip()
    const { ctx, subprocess } = await setup({ attachments: false })
    await ctx.plugin(PngOnlyStore)
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('JPEG images are not accepted by this deployment')
    expect(subprocess.spawns).toEqual([])
  })

  it('refuses on a model that does not take images, naming the video', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    const result = await readVideo(ctx, { file_path: 'clip.mp4' }, agentOn('text-model'))
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('cannot read "clip.mp4" as a video: model "text-model" does not declare image input; switch to an image-capable model to read videos')

    const noRoute = await readVideo(ctx, { file_path: 'clip.mp4' }, agentOn(undefined))
    expect(noRoute.isError).toBe(true)
    expect(text(noRoute)).toContain('cannot read "clip.mp4" as a video: the current model route could not be resolved')
    expect(subprocess.spawns).toEqual([])
  })

  it('reports a missing file and a directory through the fs vocabulary', async () => {
    await mkdir(join(workDir(), 'folder.mp4'))
    const { ctx, subprocess } = await setup()
    const observed: { path: string; kind: string }[] = []
    ctx.on('fs/observed', (target, observation) => void observed.push({ path: target.displayPath, kind: observation.kind }))
    const missing = await readVideo(ctx, { file_path: 'absent.mp4' })
    expect(missing.isError).toBe(true)
    expect(text(missing)).toContain('not found')
    expect(observed).toEqual([{ path: join(workDir(), 'absent.mp4'), kind: 'absent' }])

    const directory = await readVideo(ctx, { file_path: 'folder.mp4' })
    expect(directory.isError).toBe(true)
    expect(text(directory)).toContain('not a regular file')
    expect(subprocess.spawns).toEqual([])
  })

  it('does not count as a read of the file for the edit policy', async () => {
    await clip()
    const { ctx } = await setup()
    const observed: string[] = []
    ctx.on('fs/observed', (_target, observation) => void observed.push(observation.kind))
    await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    expect(observed).toEqual([])
  })

  it.each(['ffprobe', 'ffmpeg'])('says how to fix a host without %s', async (program) => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    subprocess.missing.add(program)
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(`cannot read "${path}" as a video: ffmpeg and ffprobe were not found on the host; install ffmpeg to read videos`)
    expect(subprocess.spawns).toEqual([])
  })
})

describe('registration surface', () => {
  it('withdraws read_video when the subprocess service is disposed and restores it on remount', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime, { mode: 'native' })
    await ctx.plugin(LocalFileSystem, { cwd: workDir() })
    await ctx.plugin(LocalAttachmentStore, { neoHome: homeDir() })
    const subprocessFiber = await ctx.plugin(FakeSubprocess)
    await ctx.plugin(ToolFs)
    const names = () => ctx.tools.schemas().map(schema => schema.name).sort()
    expect(names()).toContain('read_video')

    await subprocessFiber.dispose()
    expect(names()).toEqual(['attach_file', 'edit', 'list_dir', 'read', 'read_image', 'write'])

    await ctx.plugin(FakeSubprocess)
    expect(names()).toContain('read_video')
  })

  it('keeps read_video calls from overlapping, time-boxes them, and presents a read-family card', async () => {
    const { ctx } = await setup()
    // A decoder's memory is up to the file it is given, so sibling calls take turns.
    expect(ctx.tools.executionMode({
      signal: testToolSignal, callId: CallId('video-parallel'), name: 'read_video', arguments: { file_path: 'a.mp4' },
    })).toEqual({ kind: 'exclusive' })
    const tool = ctx.tools.get('read_video')
    expect(tool?.timeoutMs).toBe(VIDEO_TIMEOUT_MS)
    expect(tool?.presentCall?.({ file_path: 'demo.mp4' })).toEqual({
      card: 'generic',
      title: 'Read video demo.mp4',
      kind: 'read',
      locations: [{ path: 'demo.mp4' }],
    })
  })
})
