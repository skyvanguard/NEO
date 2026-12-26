/**
 * How `read_video` deals with ffprobe and ffmpeg when they do not simply
 * succeed: every refusal that comes from a program, cancellation at each step,
 * and the line that keeps the reads of one process from overlapping. The
 * programs are the scripted ones of `read-video-kit.ts`.
 */

import { getEventListeners } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { SubprocessSpawnSpec } from '@neo/subprocess'
import { VIDEO_TIMEOUT_MS } from '../src/read-video.ts'
import {
  ABORTED, agentOn, clip, clipWith, defaultRun, grabbedAt, grabs, isCutSearch, isGrab, isListing, JPEG_16X16, readVideo, scenes, searches,
  setup, text, useVideoWorkspace,
} from './read-video-kit.ts'
import type { FakeSubprocess, ScriptedRun } from './read-video-kit.ts'

useVideoWorkspace()

describe('refusals from the programs', () => {
  it('reports a file the fixed parser rejects, quoting a bounded, cleaned first line', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ exitCode: 1, stderr: '\n[mov,mp4 @ 0x55]\tmoov atom\u0007 not found\nclip.mp4: Invalid data found when processing input\n' })
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(`cannot read "${path}" as a video: it is not a readable .mp4 file ([mov,mp4 @ 0x55] moov atom  not found)`)
    expect(subprocess.spawns).toHaveLength(1)

    subprocess.handler = () => ({ exitCode: 1, stderr: 'x'.repeat(500) })
    const long = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(text(long)).toContain(`(${'x'.repeat(200)}…)`)
    expect(text(long)).not.toContain('x'.repeat(201))

    // Characters that would reorder or break up the text around the quote do not reach the model.
    subprocess.handler = () => ({ exitCode: 1, stderr: 'moov\u202Eatom\u2028not\u0085found\u200B\r\n' })
    const disguised = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(text(disguised)).toContain('it is not a readable .mp4 file (moov atom not found)')

    // The cut counts whole characters: one that takes two code units is kept or dropped, never halved.
    subprocess.handler = () => ({ exitCode: 1, stderr: `${'x'.repeat(199)}😀😀` })
    const paired = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(text(paired)).toContain(`(${'x'.repeat(199)}😀…)`)
  })

  it('reports a probe that fails silently, was killed, or left no readers', async () => {
    const path = await clip('clip.MKV')
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ exitCode: null })
    const killed = await readVideo(ctx, { file_path: 'clip.MKV' })
    expect(killed.isError).toBe(true)
    expect(text(killed)).toContain(`cannot read "${path}" as a video: it is not a readable .mkv file`)
    expect(text(killed)).not.toContain('(')

    subprocess.dropReaders = true
    subprocess.handler = () => ({})
    const blind = await readVideo(ctx, { file_path: 'clip.MKV' })
    expect(blind.isError).toBe(true)
    expect(text(blind)).toContain('it has no video stream')
  })

  it('names the pixel limit when a decoder refuses the picture, at the probe or at a frame', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup({ storeConfig: { maxImagePixels: 1000 } })
    const stderr = '[mpeg4 @ 0x607860d319c0] [IMGUTILS @ 0x7ffd145267d0] Picture size 320x240 exceeds specified max pixel count 1000, see the documentation if you wish to increase it\n'
    const refusal = `cannot read "${path}" as a video: its pictures exceed the 1000 pixel limit for video frames`
    // One decoder fails the probe outright; another lets it finish with a 0x0 picture.
    const zeroSized = JSON.stringify({ streams: [{ codec_type: 'video', width: 0, height: 0 }], format: { duration: '2' } })
    for (const run of [{ exitCode: 1, stderr }, { stdout: [zeroSized], stderr }]) {
      subprocess.spawns = []
      subprocess.handler = () => run
      const result = await readVideo(ctx, { file_path: 'clip.mp4' })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain(refusal)
      expect(subprocess.spawns).toHaveLength(1)
    }

    subprocess.handler = grabs({ exitCode: 234, stderr })
    const atFrame = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    expect(atFrame.isError).toBe(true)
    expect(text(atFrame)).toContain(refusal)
  })

  it('refuses a start at or past the end of the video', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    const result = await readVideo(ctx, { file_path: 'clip.mp4', start: 60 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(`cannot read "${path}" as a video: start (60 s) is at or past its end (60 s)`)
    expect(subprocess.spawns).toHaveLength(1)
  })

  it('reports a frame that fails to decode, with and without a reason', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = grabs({ exitCode: 183, stderr: 'Error while decoding stream #0:0' })
    const explained = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(explained.isError).toBe(true)
    expect(text(explained)).toContain(`cannot read "${path}" as a video: the frame at 15 s could not be decoded (Error while decoding stream #0:0)`)
    // The probe, the search for picture changes, the listing, and the first frame.
    expect(subprocess.spawns).toHaveLength(4)

    subprocess.handler = grabs({ exitCode: 1 })
    const silent = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(text(silent)).toMatch(/the frame at 15 s could not be decoded$/)
  })

  it('stops a frame that outgrows the image byte limit and keeps none of it', async () => {
    await clip()
    const { ctx, subprocess } = await setup({ storeConfig: { maxImageBytes: 150 } })
    const oversized = { stdout: [JPEG_16X16.subarray(0, 100), JPEG_16X16.subarray(100, 200), JPEG_16X16.subarray(200)], exitCode: null }
    subprocess.handler = grabs(oversized)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('the frame at 30 s is larger than the 150 bytes this deployment accepts for one image; ask for a smaller width')
    expect(subprocess.terminated).toBe(1)
    // The rest of the output was still read, so the process was not left blocked on a full pipe: the listing's and the frame's.
    expect(subprocess.drained).toBe(2)

    // A provider that closes the pipe under the process it terminates changes nothing about the refusal.
    subprocess.closesPipeOnTerminate = true
    const closed = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    expect(closed.isError).toBe(true)
    expect(text(closed)).toContain('the frame at 30 s is larger than the 150 bytes this deployment accepts for one image; ask for a smaller width')
    expect(subprocess.terminated).toBe(2)
  })

  it('refuses frames that together outgrow the image bytes of one message', async () => {
    const path = await clip()
    const limit = JPEG_16X16.length * 2
    const { ctx, subprocess } = await setup({ storeConfig: { maxMessageImageBytes: limit } })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 3 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(
      `cannot read "${path}" as a video: its frames exceed the ${limit} bytes of images this deployment accepts in one message; ask for fewer frames or a smaller width`,
    )
    expect(grabbedAt(subprocess)).toHaveLength(3)

    const fitting = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(fitting.isError).toBe(false)
  })

  it('reports a file whose frames cannot be listed', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = spec => (isListing(spec) ? { exitCode: 1, stderr: 'clip.mp4: Invalid data found when processing input' } : defaultRun(spec))
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(`cannot read "${path}" as a video: it is not a readable .mp4 file (clip.mp4: Invalid data found when processing input)`)
    expect(subprocess.spawns).toHaveLength(3)
  })

  it('refuses a video that lists no frame at all', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = clipWith([])
    const result = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(`cannot read "${path}" as a video: no frame could be decoded between 0 s and 60 s`)
    expect(grabbedAt(subprocess)).toEqual([])

    // The same when the listing complained on its way to finding none.
    subprocess.handler = spec => (isListing(spec) ? { stdout: [], stderr: 'Invalid NAL unit size' } : defaultRun(spec))
    const complained = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(complained.isError).toBe(true)
    expect(text(complained)).toContain('no frame could be decoded between 0 s and 60 s')
  })

  it('refuses when no instant of the range yields a picture', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = grabs({ stdout: [] })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', start: 58, frames: 2 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(`cannot read "${path}" as a video: no frame could be decoded between 58 s and 60 s`)
  })

  it('surfaces what the attachment store says about a frame it rejects', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = grabs({ stdout: ['these bytes are not a JPEG'] })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('Unsupported or malformed image data.')
    expect(result.content.every(block => block.type === 'text')).toBe(true)
  })

  it('reports a program that cannot be started', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = () => ({ throws: new Error('spawn EACCES') })
    const thrown = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(thrown.isError).toBe(true)
    expect(text(thrown)).toContain('read_video could not run ffprobe')

    subprocess.handler = grabs({ reject: new Error('spawn ENOMEM') })
    const rejected = await readVideo(ctx, { file_path: 'clip.mp4' })
    expect(rejected.isError).toBe(true)
    expect(text(rejected)).toContain('read_video could not run ffmpeg')
  })

  it('reports a program that fails to start while its pipe is still open, leaving no rejection unobserved', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    const unobserved: unknown[] = []
    const note = (reason: unknown): void => { unobserved.push(reason) }
    process.on('unhandledRejection', note)
    try {
      subprocess.handler = grabs({ stdout: [JPEG_16X16], rejectsEarly: new Error('spawn EAGAIN') })
      const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('read_video could not run ffmpeg')
      // An unobserved rejection is reported a turn of the event loop later.
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(unobserved).toEqual([])
    } finally {
      process.off('unhandledRejection', note)
    }
  })

  it('reports a program whose output pipe breaks on its own', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = grabs({ stdout: [JPEG_16X16.subarray(0, 100)], breaksPipe: new Error('read EPIPE') })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('read_video could not run ffmpeg')
    // Nothing reads its output any more, so the program is not left running.
    expect(subprocess.terminated).toBe(1)
  })
})

describe('a search for picture changes that does not reach the end of the range', () => {
  const STOPPED = 'The search for picture changes stopped before the end of the range, so frames are evenly spaced.'
  const STOP_LOG = 'read_video: the search for picture changes in "%s" stopped after %d were found: %s'

  /** Watch what the harness logs as a warning, and keep it out of the test output. */
  function warnings(ctx: Awaited<ReturnType<typeof setup>>['ctx']) {
    return vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
  }

  /**
   * Run `read` in a call that has `leftMs` of its two minutes left by the time its first program starts: 40 ms
   * unless told otherwise, so that its search for picture changes is given 20 ms.
   */
  async function nearItsEnd<T>(subprocess: FakeSubprocess, search: ScriptedRun, read: () => Promise<T>, leftMs = 40): Promise<T> {
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    subprocess.handler = (spec) => {
      now = VIDEO_TIMEOUT_MS - leftMs
      return isCutSearch(spec) ? search : defaultRun(spec)
    }
    try {
      return await read()
    } finally {
      clock.mockRestore()
    }
  }

  /** A search that printed one change and then never ends by itself. */
  const endless = (): ScriptedRun => ({ stdout: [scenes([[6, 0.6]])], holds: new Promise(() => undefined), exitCode: null })

  it('spaces the frames evenly and says what it found before it failed, and logs the failure', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    const warn = warnings(ctx)
    // A file damaged past its twentieth second: the decoder gives up there.
    const complaint = 'Error while decoding stream #0:0: Invalid data found when processing input'
    subprocess.handler = searches({ stdout: [scenes([[6, 0.6], [7, 0.7]])], exitCode: 187, stderr: `${complaint}\n` })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 4 })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain(`no audio track\n${STOPPED} Found before it stopped: 6 s, 7 s.\n4 frames follow as images, `)
    // Nothing is known of the range past where the search stopped, so the frames do not follow the two changes.
    expect(grabbedAt(subprocess)).toEqual(['7.480000', '22.480000', '37.480000', '52.480000'])
    expect(warn).toHaveBeenCalledExactlyOnceWith(STOP_LOG, path, 2, complaint)
  })

  it('lists the strongest of what it found before it stopped, and how many that was, when it found more than a result lists', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    warnings(ctx)
    // A change every second for fifty seconds, the first forty of them the strongest.
    const many = Array.from({ length: 50 }, (_, index): [number, number] => [index + 1, index < 40 ? 0.6 : 0.3])
    subprocess.handler = searches({ stdout: [scenes(many)], exitCode: 187 })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    const listed = Array.from({ length: 40 }, (_, index) => `${index + 1} s`).join(', ')
    expect(text(result)).toContain(`${STOPPED} Found before it stopped: ${listed} (the 40 strongest of 50).\n2 frames follow as images, `)
    expect(grabbedAt(subprocess)).toEqual(['15.000000', '45.000000'])
  })

  it('says only that the search stopped when it had found nothing', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    const warn = warnings(ctx)
    // An ffmpeg built without the filter, and one that was killed.
    for (const [run, reason] of [
      [{ exitCode: 8, stderr: '[AVFilterGraph @ 0x5581] No such filter: \'select\'\n' }, '[AVFilterGraph @ 0x5581] No such filter: \'select\''],
      [{ exitCode: null }, 'the program gave no reason'],
    ] as const) {
      warn.mockClear()
      subprocess.handler = searches(run)
      const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
      expect(result.isError).toBe(false)
      expect(text(result)).toMatch(new RegExp(`no audio track\\n${STOPPED}\\n2 frames follow as images, [^\\n]+\\n1\\. 15 s\\n2\\. 45 s\\n</content>`))
      expect(warn).toHaveBeenCalledExactlyOnceWith(STOP_LOG, path, 0, reason)
    }
  })

  it('reads the last line of a search that ended by itself, and not that of one that was stopped half way through it', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    warnings(ctx)
    const unfinished = `${scenes([[6, 0.6]])}frame:1    pts:1   pts_time:20\nlavfi.scene_score=0.`
    subprocess.handler = searches({ stdout: [unfinished], exitCode: 187 })
    expect(text(await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }))).toContain(`${STOPPED} Found before it stopped: 6 s.\n`)
    subprocess.handler = searches({ stdout: [scenes([[6, 0.6]]).trimEnd()] })
    expect(text(await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }))).toContain('Picture change found at 6 s; ')
  })

  it('stops a search still running when half of the time the call had left has gone by, and still returns frames', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    const warn = warnings(ctx)
    const result = await nearItsEnd(subprocess, endless(), () => readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }))
    expect(result.isError).toBe(false)
    expect(text(result)).toMatch(new RegExp(`no audio track\\n${STOPPED} Found before it stopped: 6 s\\.\\n2 frames follow as images, [^\\n]+\\n1\\. 15 s\\n2\\. 45 s\\n</content>`))
    expect(subprocess.terminated).toBe(1)
    // The frames were listed and decoded after the search was gone.
    expect(subprocess.spawns.map(spec => [isCutSearch(spec), isListing(spec), isGrab(spec)].indexOf(true))).toEqual([-1, 0, 1, 2, 2])
    expect(subprocess.mostAlive).toBe(1)
    expect(warn).toHaveBeenCalledExactlyOnceWith(STOP_LOG, path, 1, 'it was still running after the 20 ms it was given')
  })

  it('counts a search that ended well just as its time ran out as one that finished', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    const warn = warnings(ctx)
    // Told to stop, the program ends with exit code 0 all the same: it had reached the end of the range.
    const finishing: ScriptedRun = { stdout: [scenes([[6, 0.6]])], holds: new Promise(() => undefined) }
    const result = await nearItsEnd(subprocess, finishing, () => readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }))
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('Picture change found at 6 s; frames are placed one per shot, more in the longer shots.\n')
    expect(grabbedAt(subprocess)).toEqual(['3.000000', '33.000000'])
    expect(subprocess.terminated).toBe(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it.each([0, -500])('starts no search in a call with %s ms left, and says that the search did not reach the end of the range', async (leftMs) => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    const warn = warnings(ctx)
    const found: ScriptedRun = { stdout: [scenes([[6, 0.6]])] }
    const result = await nearItsEnd(subprocess, found, () => readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }), leftMs)
    expect(result.isError).toBe(false)
    expect(text(result)).toMatch(new RegExp(`no audio track\\n${STOPPED}\\n2 frames follow as images, [^\\n]+\\n1\\. 15 s\\n2\\. 45 s\\n</content>`))
    expect(subprocess.spawns.filter(isCutSearch)).toEqual([])
    expect(subprocess.terminated).toBe(0)
    expect(warn).toHaveBeenCalledExactlyOnceWith(STOP_LOG, path, 0, 'the call had no time left to start it')
  })

  it('takes a pipe the provider closes under the search it stopped as that stop, not as a failure', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    warnings(ctx)
    subprocess.closesPipeOnTerminate = true
    const result = await nearItsEnd(subprocess, endless(), () => readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }))
    expect(result.isError).toBe(false)
    expect(text(result)).toContain(`${STOPPED} Found before it stopped: 6 s.\n`)
  })

  it('reports the call as cancelled when it is cancelled while a search over its time is being stopped', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    const warn = warnings(ctx)
    const controller = new AbortController()
    const result = await nearItsEnd(
      subprocess, { ...endless(), beforeExit: () => { controller.abort() } },
      () => readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }, agentOn('vision-model'), controller.signal),
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(ABORTED)
    expect(subprocess.spawns.filter(isListing)).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it('gives a search that starts early in the call half of the two minutes, and logs nothing when it goes well', async () => {
    await clip()
    const { ctx } = await setup()
    const warn = warnings(ctx)
    const timers = vi.spyOn(globalThis, 'setTimeout')
    expect((await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })).isError).toBe(false)
    const given = timers.mock.calls.map(([, ms]) => ms).filter((ms): ms is number => typeof ms === 'number' && ms > 1000)
    timers.mockRestore()
    // Two times are set: the one the frames have as a whole, and within it the one of the search.
    expect(given).toHaveLength(2)
    const [frames, search] = given as [number, number]
    expect(frames).toBeGreaterThan(VIDEO_TIMEOUT_MS - 5000)
    expect(frames).toBeLessThanOrEqual(VIDEO_TIMEOUT_MS)
    expect(search).toBeGreaterThan(VIDEO_TIMEOUT_MS / 2 - 5000)
    expect(search).toBeLessThanOrEqual(VIDEO_TIMEOUT_MS / 2)
    expect(warn).not.toHaveBeenCalled()
  })

  it('names the pixel limit when the decoder refuses the picture during the search', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup({ storeConfig: { maxImagePixels: 1000 } })
    const stderr = '[h264 @ 0x607860d319c0] [IMGUTILS @ 0x7ffd145267d0] Picture size 320x240 exceeds specified max pixel count 1000, see the documentation if you wish to increase it\n'
    subprocess.handler = searches({ exitCode: 234, stderr })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(`cannot read "${path}" as a video: its pictures exceed the 1000 pixel limit for video frames`)
    expect(subprocess.spawns.filter(isListing)).toEqual([])
  })

  it('fails the read when the program cannot be started for the search, as at any other step', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = searches({ throws: new Error('spawn EAGAIN') })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('read_video could not run ffmpeg')
  })
})

describe('cancellation', () => {
  it('spawns nothing once the call is already cancelled', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    // Resolving the programs is the last step before the first spawn.
    subprocess.resolveExecutable = (command) => {
      if (command === 'ffmpeg') controller.abort()
      return Promise.resolve(`/usr/bin/${command}`)
    }
    const result = await readVideo(ctx, { file_path: 'clip.mp4' }, agentOn('vision-model'), controller.signal)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(ABORTED)
    expect(subprocess.spawns).toEqual([])
  })

  it('reports a lookup that fails because the call was cancelled as a cancellation, not as a missing program', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    subprocess.resolveExecutable = () => {
      controller.abort()
      return Promise.reject(new Error('the lookup was aborted'))
    }
    const result = await readVideo(ctx, { file_path: 'clip.mp4' }, agentOn('vision-model'), controller.signal)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(ABORTED)
    expect(text(result)).not.toContain('not found on the host')
    expect(subprocess.spawns).toEqual([])
  })

  it('reports a cancellation that kills a running program, however the program ends', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    const failing = new AbortController()
    subprocess.handler = () => ({ beforeExit: () => { failing.abort() }, reject: new Error('killed') })
    const rejected = await readVideo(ctx, { file_path: 'clip.mp4' }, agentOn('vision-model'), failing.signal)
    expect(rejected.isError).toBe(true)
    expect(text(rejected)).toContain(ABORTED)

    const exiting = new AbortController()
    subprocess.handler = () => ({ beforeExit: () => { exiting.abort() }, exitCode: null })
    const exited = await readVideo(ctx, { file_path: 'clip.mp4' }, agentOn('vision-model'), exiting.signal)
    expect(exited.isError).toBe(true)
    expect(text(exited)).toContain(ABORTED)
  })

  it('reports a cancellation while picture changes are looked for, the frames are being listed or a frame is being decoded', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    for (const isCancelled of [isCutSearch, isListing, isGrab]) {
      const controller = new AbortController()
      subprocess.spawns = []
      const cancelling = { beforeExit: () => { controller.abort() }, exitCode: null }
      subprocess.handler = spec => (isCancelled(spec) ? { ...defaultRun(spec), ...cancelling } : defaultRun(spec))
      const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 3 }, agentOn('vision-model'), controller.signal)
      expect(result.isError).toBe(true)
      expect(text(result)).toContain(ABORTED)
      // Nothing was started after the cancelled program.
      expect(isCancelled(subprocess.spawns.at(-1)!)).toBe(true)
      expect(subprocess.spawns.filter(isGrab).length).toBeLessThanOrEqual(1)
    }
  })
})

describe('cancellation between programs', () => {
  it('starts no further program once the call is cancelled between two of them', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    const controller = new AbortController()
    const save = ctx.attachments.saveImage.bind(ctx.attachments)
    // The first frame is decoded and stored; the call is cancelled before the second is asked for.
    vi.spyOn(ctx.attachments, 'saveImage').mockImplementation(async (input) => {
      const stored = await save(input)
      controller.abort()
      return stored
    })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }, agentOn('vision-model'), controller.signal)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(ABORTED)
    expect(grabbedAt(subprocess)).toHaveLength(1)
  })
})

describe('one read at a time', () => {
  /** The file a program was started on. */
  const fileOf = (spec: SubprocessSpawnSpec): string => spec.argv.find(argument => argument.startsWith('file:')) as string

  /** Resolves once `count` calls have looked up their three programs and reached the line. */
  async function inLine(subprocess: FakeSubprocess, count: number): Promise<void> {
    await vi.waitFor(() => { expect(subprocess.lookups).toBe(count * 3) })
    await new Promise(resolve => setTimeout(resolve, 0))
  }

  it('runs reads made at the same moment one after another, each whole', async () => {
    for (const name of ['a.mp4', 'b.mp4', 'c.mp4']) await clip(name)
    const { ctx, subprocess } = await setup()
    // Three agents, or three sessions: nothing above the tool keeps these calls apart.
    const results = await Promise.all([
      readVideo(ctx, { file_path: 'a.mp4', frames: 3 }),
      readVideo(ctx, { file_path: 'b.mp4', frames: 3 }),
      readVideo(ctx, { file_path: 'c.mp4', frames: 2 }),
    ])
    expect(results.map(result => result.isError)).toEqual([false, false, false])
    // Each read: a probe, a search for picture changes, a listing, and its frames.
    expect(subprocess.spawns).toHaveLength(17)
    expect(subprocess.mostAlive).toBe(1)
    // Not program by program: every program of one read ran before the first of the next.
    const order = subprocess.spawns.map(fileOf)
    expect(order.filter((file, index) => file !== order[index - 1])).toHaveLength(3)
  })

  it('lets a call cancelled while in line give up at once, without letting the one behind it start early', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    subprocess.handler = spec => (subprocess.spawns.length === 1 ? { ...defaultRun(spec), holds: held } : defaultRun(spec))
    const first = readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    await inLine(subprocess, 1)
    expect(subprocess.spawns).toHaveLength(1)

    const controller = new AbortController()
    const second = readVideo(ctx, { file_path: 'clip.mp4', frames: 1 }, agentOn('vision-model'), controller.signal)
    // The third joins the line behind the second, not beside it.
    await inLine(subprocess, 2)
    const third = readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    try {
      await inLine(subprocess, 3)
      controller.abort()
      const cancelled = await second
      expect(cancelled.isError).toBe(true)
      expect(text(cancelled)).toContain(ABORTED)
      // The first call's program is still running: the cancelled call did not wait for it, and the third did not jump ahead.
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(subprocess.spawns).toHaveLength(1)
    } finally {
      // The line outlives a test: a held program would block every test after this one.
      release()
    }
    expect((await first).isError).toBe(false)
    expect((await third).isError).toBe(false)
    expect(subprocess.spawns).toHaveLength(6)
    expect(subprocess.mostAlive).toBe(1)
  })

  it('keeps the line moving after a read fails', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = spec => (subprocess.spawns.length === 1 ? { throws: new Error('spawn EACCES') } : defaultRun(spec))
    const results = await Promise.all([
      readVideo(ctx, { file_path: 'clip.mp4', frames: 1 }),
      readVideo(ctx, { file_path: 'clip.mp4', frames: 1 }),
    ])
    // Whichever reached the line first met the failing program; the other read went through.
    expect(results.map(result => result.isError).sort()).toEqual([false, true])
  })

  it('does not hand the line on while a program it had to stop is still alive', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    let release = (): void => undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    let isBroken = false
    subprocess.handler = (spec) => {
      // The first read waits at its first program until the second is in line behind it.
      if (subprocess.spawns.length === 1) return { ...defaultRun(spec), holds: gate }
      if (!isListing(spec) || isBroken) return defaultRun(spec)
      // Then its listing loses its pipe, and only dies a moment after it is told to.
      isBroken = true
      return { ...defaultRun(spec), breaksPipe: new Error('read EPIPE'), holds: new Promise<void>(() => undefined) }
    }
    const reads = [readVideo(ctx, { file_path: 'clip.mp4', frames: 1 }), readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })]
    try {
      await inLine(subprocess, 2)
    } finally {
      release()
    }
    const results = await Promise.all(reads)
    expect(results.map(result => result.isError).sort()).toEqual([false, true])
    expect(subprocess.terminated).toBe(1)
    expect(subprocess.mostAlive).toBe(1)
  })

  it('waits for a cancelled program to be gone even when the provider closes its pipe first', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.closesPipeOnTerminate = true
    const controller = new AbortController()
    // The first read's listing runs until its call is cancelled, and then takes a moment to die.
    const endless = new Promise<void>(() => undefined)
    subprocess.handler = spec => (subprocess.spawns.length === 2 ? { ...defaultRun(spec), holds: endless } : defaultRun(spec))
    const first = readVideo(ctx, { file_path: 'clip.mp4', frames: 1 }, agentOn('vision-model'), controller.signal)
    await vi.waitFor(() => { expect(subprocess.spawns).toHaveLength(2) })
    const second = readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })
    await inLine(subprocess, 2)
    controller.abort()
    const cancelled = await first
    expect(cancelled.isError).toBe(true)
    expect(text(cancelled)).toContain(ABORTED)
    expect((await second).isError).toBe(false)
    expect(subprocess.mostAlive).toBe(1)
  })

  it('leaves nothing listening on the signal of a call once it is over', async () => {
    await clip()
    const { ctx } = await setup()
    const controller = new AbortController()
    const listening = (): number => getEventListeners(controller.signal, 'abort').length
    const before = listening()
    const read = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }, agentOn('vision-model'), controller.signal)
    expect(read.isError).toBe(false)
    const refused = await readVideo(ctx, { file_path: 'clip.mp4', start: 99 }, agentOn('vision-model'), controller.signal)
    expect(refused.isError).toBe(true)
    // A session-long signal would otherwise gather one listener for every read.
    expect(listening()).toBe(before)
  })
})
