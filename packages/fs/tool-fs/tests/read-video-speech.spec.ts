/**
 * What `read_video` does about the sound of the range it samples, over the
 * REAL local filesystem and attachment store with a scripted subprocess
 * service standing in for ffprobe, ffmpeg and the speech recognizer: the one
 * list of frames and speech, the argument that turns it off, the ranges that
 * are not transcribed, and the transcriptions that come to nothing without
 * costing the read its frames. `read-audio.spec.ts` and
 * `audio-programs.spec.ts` cover the transcription itself.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@neo/cordis'
import { RUN_CODE_NAME } from '@neo/tools'
import { SPEECH_MIN_TIMEOUT_MS } from '../src/audio-speech.ts'
import { formatVideoReadOutput, TRANSCRIPT_RETURN_MARGIN_MS, VIDEO_MAX_PIXELS, VIDEO_TIMEOUT_MS } from '../src/read-video.ts'
import type { VideoReadValue } from '../src/read-video.ts'
import {
  breakNextScratch, duringNextRemoval, film, isExtraction, readAudio, RECOGNIZER, RECOGNIZER_ARGS, recordingFile, refuseNextScratch,
  scratchCount, SEGMENTS, soundKept, soundProgram, SPEECH, TRANSCRIPT_LINES, useScratchWatch,
} from './read-audio-kit.ts'
import {
  ABORTED, agentOn, call, clip, CONFINED, cutsAt, FakeRuntime, FakeSubprocess, framesFollow, grabs, isGrab, NO_CHANGE, ONE_FRAME, PER_SHOT,
  PROBED, readVideo, setup, text, useVideoWorkspace,
} from './read-video-kit.ts'
import type { ScriptedRun } from './read-video-kit.ts'

useVideoWorkspace()
useScratchWatch()

/** The facts a read of the film reports. */
const FILMED = { ...PROBED, hasAudio: true }

/** How the envelope opens the list of a read whose speech is listed with its frames. */
function listedWith(stretch: string, count = 2): string {
  const frames = count === 1 ? ONE_FRAME.slice(0, -1) : framesFollow(count).slice(0, -1)
  return `${frames}. Below, by time: the frame${count === 1 ? '' : 's'}, numbered, and what is said from ${stretch}, each line in brackets at the second it starts:`
}

/** The line of the envelope for a range that was to be transcribed and was not. */
function untold(why: string): string {
  return `What is said was not transcribed: ${why}`
}

const WAYS_OUT = 'Narrow the range, or call read_audio for the sound alone.'

/** How a transcription that failed is logged: the file, the reason and the words for it, and then the error itself. */
const GAP_LOG = 'read_video: what is said in "%s" was not transcribed (%s): %s: %o'

/** The whole time a call has in a deployment that transcribes up to the default bound. */
const TOOL_TIMEOUT_MS = VIDEO_TIMEOUT_MS + SPEECH_MIN_TIMEOUT_MS

/**
 * The one warning a read logged.
 * @param warn - the spy on the logger.
 * @returns what the warning says ahead of the error, and the error it carries.
 */
function logged(warn: { mock: { calls: unknown[][] } }): { said: unknown[]; error: unknown } {
  expect(warn.mock.calls).toHaveLength(1)
  const args = warn.mock.calls[0] as unknown[]
  return { said: args.slice(0, -1), error: args.at(-1) }
}

/**
 * Put the timers of every test of a block in the hands of the test. They still run with the clock, so the scripted
 * programs end as they always do, and a time that is minutes away runs out when the script of the test says so
 * and never by itself: what a test finds does not depend on how loaded the machine it runs on is.
 */
function useHeldTimers(): void {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true }) })
  afterEach(() => { vi.useRealTimers() })
}

/** Have the time of the frames of every call under way run out. */
function frameTimeUp(): void {
  vi.advanceTimersByTime(VIDEO_TIMEOUT_MS)
}

/** Have the whole time of every call under way run out, and with it the time of its sound. */
function timeUp(): void {
  vi.advanceTimersByTime(TOOL_TIMEOUT_MS)
}

/** A deployment that transcribes, playing the film unless told otherwise. */
async function filming(handler: FakeSubprocess['handler'] = film(), toolFs: { speechMaxSeconds?: number } = {}) {
  const { ctx, subprocess } = await setup({ toolFs: { ...SPEECH, ...toolFs } })
  subprocess.handler = handler
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
  return { ctx, subprocess, warn }
}

/** The programs that dealt with sound so far, in order. */
function soundPrograms(subprocess: FakeSubprocess): (string | undefined)[] {
  return subprocess.spawns.map(soundProgram).filter(program => program !== undefined)
}

/** The structured value of a read of the film, as a program in Code Mode receives it. */
async function valueOf(args: object, handler: FakeSubprocess['handler'] = film(), toolFs: { speechMaxSeconds?: number } = {}) {
  const { ctx, subprocess } = await setup({ toolMode: 'code', toolFs: { ...SPEECH, ...toolFs } })
  vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
  subprocess.handler = handler
  const runtime = ctx.codeRuntime as FakeRuntime
  runtime.behavior = async request => ({ logs: [], value: await request.bindings[0]!.functions.read_video!(args) })
  const result = await call(ctx, RUN_CODE_NAME, { code: 'return await tools.read_video(args)', description: 'Watch a clip' }, agentOn('vision-model'))
  expect(result.isError).toBe(false)
  return JSON.parse(text(result).slice(text(result).indexOf('{'))) as Partial<VideoReadValue>
}

/**
 * Run `read` in a call whose time for the sound is already over by `overMs` when the sound's turn comes: the clock
 * jumps there as the one frame of the read is decoded.
 */
async function withNoTimeLeft<T>(subprocess: FakeSubprocess, overMs: number, read: () => Promise<T>): Promise<T> {
  let now = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
  const play = subprocess.handler
  subprocess.handler = (spec) => {
    if (isGrab(spec)) now = TOOL_TIMEOUT_MS - TRANSCRIPT_RETURN_MARGIN_MS + overMs
    return play(spec)
  }
  try {
    return await read()
  } finally {
    clock.mockRestore()
  }
}

/** A program that never ends by itself. */
const endless = (): ScriptedRun => ({ holds: new Promise(() => undefined), exitCode: null })

/**
 * A program that never ends by itself, and something that happens once it is running.
 * @param then - what happens: the time running out, or the call being cancelled.
 * @returns the script of the program.
 */
function endlessUntil(then: () => void): () => ScriptedRun {
  return () => {
    // Once the program is running: the service has spawned it and is waiting for it by then.
    queueMicrotask(then)
    return endless()
  }
}

describe('formatVideoReadOutput with what is said', () => {
  const frames = [{ atSeconds: 5 }, { atSeconds: 20, untilSeconds: 35 }, { atSeconds: 50 }]
  const range = { startSeconds: 0, endSeconds: 60 }

  it('lists the frames and the speech of the range in one list, by the second each is listed at', () => {
    const segments = [
      { startSeconds: 0.25, endSeconds: 4.5, text: 'Buenos días a todos.' },
      // Listed at 5 s like the first frame: the frame goes first.
      { startSeconds: 5.04, endSeconds: 9.75, text: 'Empezamos con el informe.' },
      { startSeconds: 21.3, endSeconds: 30, text: 'Esta pantalla no cambia.' },
      { startSeconds: 52, endSeconds: 58.5, text: 'Y eso es todo.' },
    ]
    expect(formatVideoReadOutput('/w/clip.mp4', FILMED, frames, { transcript: { range, segments } }, true)).toBe([
      '<path>/w/clip.mp4</path>',
      '<type>video</type>',
      '<content>',
      'h264 video, 640x360 px, 25 fps, 60 s, with an audio track',
      listedWith('0 s to 60 s', 3),
      '[0.3] Buenos días a todos.',
      '1. 5 s',
      '[5] Empezamos con el informe.',
      '2. 20 s to 35 s (unchanged)',
      '[21.3] Esta pantalla no cambia.',
      '3. 50 s',
      '[52] Y eso es todo.',
      '</content>',
    ].join('\n'))
  })

  it('keeps what it says of a file not read cleanly and of the picture changes ahead of the list', () => {
    const caution = { complaint: 'moov atom not found', lastFrameSeconds: 31.2 }
    const transcript = { range: { startSeconds: 30, endSeconds: 60 }, segments: [{ startSeconds: 41, endSeconds: 44, text: 'Sigue.' }] }
    expect(formatVideoReadOutput('clip.mp4', FILMED, [{ atSeconds: 45 }], { caution, cuts: [36], transcript }).split('\n').slice(3)).toEqual([
      'h264 video, 640x360 px, 25 fps, 60 s, with an audio track',
      'Warning: the file was not read cleanly (moov atom not found); it may be incomplete. Its last readable frame is at 31.2 s, '
      + 'and whatever is listed past that time is that frame again, not what the video held then.',
      `Picture change found at 36 s; ${PER_SHOT}`,
      listedWith('30 s to 60 s', 1),
      '[41] Sigue.',
      '1. 45 s',
      '</content>',
    ])
  })

  it('says so in a line when nothing is said, and from where on the file gave no sound', () => {
    const silent = formatVideoReadOutput('clip.mp4', FILMED, frames, { transcript: { range, segments: [] } }).split('\n')
    expect(silent.slice(3, 7)).toEqual([
      'h264 video, 640x360 px, 25 fps, 60 s, with an audio track', 'No speech was found from 0 s to 60 s.', framesFollow(3), '1. 5 s',
    ])
    const noSound = 'The file gave no sound from 40 s to 60 s: its sound track has none there, or the file is cut short.'
    const cut = formatVideoReadOutput('clip.mp4', FILMED, frames, { transcript: { range, segments: [], noSoundFrom: 40 } }).split('\n')
    expect(cut.slice(4, 7)).toEqual(['No speech was found from 0 s to 60 s.', noSound, framesFollow(3)])
    const spoken = { range, segments: [{ startSeconds: 2, endSeconds: 3, text: 'Hola.' }], noSoundFrom: 40 }
    expect(formatVideoReadOutput('clip.mp4', FILMED, frames, { transcript: spoken }).split('\n').slice(4, 7)).toEqual([
      noSound, listedWith('0 s to 60 s', 3), '[2] Hola.',
    ])
  })

  it('says why a range was not transcribed, and what to do about the two reasons a narrower range mends', () => {
    const told = (untranscribed: NonNullable<VideoReadValue['untranscribed']>): string[] =>
      formatVideoReadOutput('clip.mp4', FILMED, frames, { untranscribed }).split('\n').slice(3, 6)
    const facts = 'h264 video, 640x360 px, 25 fps, 60 s, with an audio track'
    expect(told({ reason: 'range-too-long', detail: 'the range is longer than the 30 s one call transcribes', maxSeconds: 30 }))
      .toEqual([facts, `${untold('the range is longer than the 30 s one call transcribes.')} ${WAYS_OUT}`, framesFollow(3)])
    expect(told({ reason: 'out-of-time', detail: 'the time this call had ran out first' }))
      .toEqual([facts, `${untold('the time this call had ran out first.')} ${WAYS_OUT}`, framesFollow(3)])
    expect(told({ reason: 'recognizer-failed', detail: 'the speech recognizer failed (no model)' }))
      .toEqual([facts, untold('the speech recognizer failed (no model).'), framesFollow(3)])
    // The facts already say that a video has no audio track.
    const mute = formatVideoReadOutput('clip.mp4', PROBED, frames, { untranscribed: { reason: 'no-audio-track', detail: 'the video has no audio track' } })
    expect(mute.split('\n').slice(3, 5)).toEqual(['h264 video, 640x360 px, 25 fps, 60 s, no audio track', framesFollow(3)])
  })
})

describe('what is said in the range of a read', () => {
  it('has the range transcribed once the frames are stored, and lists what is said with them', async () => {
    const path = await clip()
    const { ctx, subprocess, warn } = await filming()
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe([
      `<path>${path}</path>`,
      '<type>video</type>',
      '<content>',
      'h264 video, 640x360 px, 25 fps, 60 s, with an audio track',
      NO_CHANGE,
      listedWith('0 s to 60 s'),
      '[0.3] Buenos días a todos.',
      '[5] Empezamos con el informe.',
      '1. 15 s',
      '2. 45 s',
      '</content>',
    ].join('\n'))
    expect(result.content.filter(block => block.type === 'image')).toHaveLength(2)
    // The sound comes after the last frame: its probe, the stretch, and the recognizer over the scratch file.
    const afterFrames = subprocess.spawns.slice(subprocess.spawns.findLastIndex(isGrab) + 1)
    expect(afterFrames.map(soundProgram)).toEqual(['soundProbe', 'extraction', 'recognizer'])
    expect(soundPrograms(subprocess)).toHaveLength(3)
    const guards = [
      '-hide_banner', '-v', 'error', '-protocol_whitelist', 'file', '-max_pixels', String(VIDEO_MAX_PIXELS), '-threads', '2',
      '-enable_drefs', '0', '-use_absolute_path', '0', '-f', 'mov',
    ]
    expect([...afterFrames[1]!.argv]).toEqual([
      ...CONFINED, '/usr/bin/ffmpeg', '-nostdin', ...guards, '-ss', '0.000', '-t', '60.000', '-i', `file:${path}`,
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-af', 'aresample=async=1:first_pts=0,apad=pad_dur=2',
      '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
    ])
    expect(afterFrames[2]!.argv.slice(0, -1)).toEqual([RECOGNIZER, ...RECOGNIZER_ARGS])
    expect(subprocess.mostAlive).toBe(1)
    expect(scratchCount()).toBe(1)
    expect(warn).not.toHaveBeenCalled()
  })

  it('transcribes the range it samples and nothing else, on the clock of the frames', async () => {
    await clip()
    const { ctx, subprocess } = await filming(film({}, cutsAt([[6, 0.6]])))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', start: 10, end: 30, frames: 2 })
    expect(text(result)).toContain([
      `Picture change found at 16 s; ${PER_SHOT}`,
      listedWith('10 s to 30 s'),
      '[10.3] Buenos días a todos.',
      '1. 13 s',
      '[15] Empezamos con el informe.',
      '2. 23 s',
      '</content>',
    ].join('\n'))
    const extraction = subprocess.spawns.find(isExtraction)!
    expect(extraction.argv.slice(extraction.argv.indexOf('-ss'), extraction.argv.indexOf('-i'))).toEqual(['-ss', '10.000', '-t', '20.000'])
  })

  it('hands a program the transcript as a value, with the range it covers', async () => {
    await clip()
    const value = await valueOf({ file_path: 'clip.mp4', frames: 2 })
    expect(value.transcript).toEqual({ range: { startSeconds: 0, endSeconds: 60 }, segments: SEGMENTS })
    expect(value).not.toHaveProperty('untranscribed')
    expect(value.frames?.map(frame => frame.atSeconds)).toEqual([15, 45])
  })

  it('says that nothing is said in a range without speech, and lists the frames as a read without sound does', async () => {
    await clip()
    const { ctx } = await filming(film({ recognizer: { stdout: [] } }))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(text(result)).toContain(`with an audio track\n${NO_CHANGE}\nNo speech was found from 0 s to 60 s.\n${framesFollow(2)}\n1. 15 s\n2. 45 s\n</content>`)
    expect((await valueOf({ file_path: 'clip.mp4', frames: 2 }, film({ recognizer: { stdout: [] } }))).transcript)
      .toEqual({ range: { startSeconds: 0, endSeconds: 60 }, segments: [] })
  })

  it('says from where on the sound track of a video gave no sound', async () => {
    await clip()
    // Forty seconds of sound under a minute of pictures.
    const short = film({}, undefined, 40)
    const { ctx } = await filming(short)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(text(result)).toContain([
      NO_CHANGE,
      'The file gave no sound from 40 s to 60 s: its sound track has none there, or the file is cut short.',
      listedWith('0 s to 60 s'),
    ].join('\n'))
    expect((await valueOf({ file_path: 'clip.mp4', frames: 2 }, short)).transcript?.noSoundFrom).toBe(40)
  })

  it('leaves the sound alone when the call asks for the frames only', async () => {
    await clip()
    const { ctx, subprocess } = await filming()
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2, transcript: false })
    expect(text(result)).toContain(`60 s, with an audio track (not included; read_audio transcribes it)\n${NO_CHANGE}\n${framesFollow(2)}\n1. 15 s\n2. 45 s\n</content>`)
    expect(soundPrograms(subprocess)).toEqual([])
    expect(scratchCount()).toBe(0)
    const value = await valueOf({ file_path: 'clip.mp4', frames: 2, transcript: false })
    expect(value).not.toHaveProperty('transcript')
    expect(value).not.toHaveProperty('untranscribed')
  })

  it('has nothing to transcribe at a single instant', async () => {
    await clip()
    const { ctx, subprocess } = await filming()
    const result = await readVideo(ctx, { file_path: 'clip.mp4', start: 5, end: 5 })
    expect(text(result)).toContain(`60 s, with an audio track (not included; read_audio transcribes it)\n${ONE_FRAME}\n1. 5 s\n</content>`)
    expect(soundPrograms(subprocess)).toEqual([])
    expect(await valueOf({ file_path: 'clip.mp4', start: 5, end: 5 })).not.toHaveProperty('untranscribed')
  })

  it('does not transcribe a range longer than one call takes, and says the limit and the two ways out', async () => {
    await clip()
    const { ctx, subprocess, warn } = await filming(film(), { speechMaxSeconds: 30 })
    const detail = 'the range is longer than the 30 s one call transcribes'
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain(`with an audio track\n${NO_CHANGE}\n${untold(`${detail}.`)} ${WAYS_OUT}\n${framesFollow(2)}\n1. 15 s\n2. 45 s\n</content>`)
    expect(soundPrograms(subprocess)).toEqual([])
    // Not a failure: nothing is logged.
    expect(warn).not.toHaveBeenCalled()
    expect((await valueOf({ file_path: 'clip.mp4', frames: 2 }, film(), { speechMaxSeconds: 30 })).untranscribed)
      .toEqual({ reason: 'range-too-long', detail, maxSeconds: 30 })

    // A range within the limit is transcribed, and so is one a fraction of a second over it: a video said to run
    // half a minute usually runs a few frames more.
    const within = await readVideo(ctx, { file_path: 'clip.mp4', start: 10, end: 40.9, frames: 2 })
    expect(text(within)).toContain(listedWith('10 s to 40.9 s'))
    const over = await readVideo(ctx, { file_path: 'clip.mp4', start: 10, end: 41, frames: 2 })
    expect(text(over)).toContain(untold(`${detail}.`))
  })

  it('says in the value that a video has no audio track, and in the envelope what it always said', async () => {
    await clip()
    // The clip of the video kit: pictures only.
    const { ctx, subprocess, warn } = await filming(cutsAt([]))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(text(result)).toContain(`60 s, no audio track\n${NO_CHANGE}\n${framesFollow(2)}\n1. 15 s\n2. 45 s\n</content>`)
    expect(soundPrograms(subprocess)).toEqual([])
    expect(warn).not.toHaveBeenCalled()
    expect((await valueOf({ file_path: 'clip.mp4', frames: 2 }, cutsAt([]))).untranscribed)
      .toEqual({ reason: 'no-audio-track', detail: 'the video has no audio track' })
  })
})

describe('a transcription that comes to nothing', () => {
  /** A read of two frames of the film whose sound goes as scripted: its envelope, its value's gap, and what was logged. */
  async function gapOf(handler: FakeSubprocess['handler'], prepare: (subprocess: FakeSubprocess) => void = () => undefined) {
    const path = await clip()
    const { ctx, subprocess, warn } = await filming(handler)
    prepare(subprocess)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(result.isError).toBe(false)
    // The frames are there whatever the sound came to.
    expect(result.content.filter(block => block.type === 'image')).toHaveLength(2)
    expect(text(result)).toContain(`\n${framesFollow(2)}\n1. 15 s\n2. 45 s\n</content>`)
    return { path, subprocess, warn, line: text(result).split('\n')[5] }
  }

  it('returns the frames and says so when the recognizer is not on the host', async () => {
    const program = 'sherpa-onnx-vad-with-offline-asr'
    const detail = `the speech recognizer "${program}" was not found on the host`
    const { path, subprocess, warn, line } = await gapOf(film(), (host) => { host.missing.add(program) })
    expect(line).toBe(untold(`${detail}.`))
    expect(soundPrograms(subprocess)).toEqual([])
    expect(scratchCount()).toBe(0)
    expect(logged(warn).said).toEqual([GAP_LOG, path, 'recognizer-missing', detail])
  })

  it('returns the frames and quotes ffmpeg when the sound cannot be decoded', async () => {
    const complaint = 'Error while decoding stream #0:1: Invalid data found when processing input'
    const broken = film({ extraction: { exitCode: 183, stderr: `${complaint}\n` } })
    const detail = `its sound could not be decoded (${complaint})`
    const { path, subprocess, warn, line } = await gapOf(broken)
    expect(line).toBe(untold(`${detail}.`))
    expect(soundPrograms(subprocess)).toEqual(['soundProbe', 'extraction'])
    expect(logged(warn).said).toEqual([GAP_LOG, path, 'sound-unreadable', detail])
    expect((await valueOf({ file_path: 'clip.mp4', frames: 2 }, broken)).untranscribed).toEqual({ reason: 'sound-unreadable', detail })
  })

  it('names itself, not read_audio, when the host would not keep the sound, and keeps what the host said for the log', async () => {
    // The scratch file is gone before the sound reaches it: the host refuses the first write.
    breakNextScratch()
    const detail = 'read_video could not keep the sound to transcribe in a scratch file'
    const { path, subprocess, warn, line } = await gapOf(film())
    expect(line).toBe(untold(`${detail}.`))
    expect(soundPrograms(subprocess)).toEqual(['soundProbe', 'extraction'])
    const { said, error } = logged(warn)
    expect(said).toEqual([GAP_LOG, path, 'sound-unreadable', detail])
    // The model is told that the sound was not kept; why the host refused is for whoever reads the log.
    expect((error as Error).message).toBe(detail)
    expect(((error as Error).cause as NodeJS.ErrnoException).code).toBe('EBADF')
  })

  it('counts a scratch file the host would not make as sound it could not get', async () => {
    const refusal = new Error('read_video could not keep the sound to transcribe in a scratch file', { cause: new Error('ENOSPC: no space left on device') })
    refuseNextScratch(refusal)
    const { subprocess, warn, line } = await gapOf(film())
    expect(line).toBe(untold('read_video could not keep the sound to transcribe in a scratch file.'))
    expect(soundPrograms(subprocess)).toEqual([])
    expect(logged(warn).error).toBe(refusal)
  })

  it('says under its own name that a program could not be started, and logs what the host said of it', async () => {
    const host = new Error('spawn EACCES')
    const detail = 'read_video could not run ffmpeg'
    const { path, warn, line } = await gapOf(film({ extraction: { throws: host } }))
    expect(line).toBe(untold(`${detail}.`))
    const { said, error } = logged(warn)
    expect(said).toEqual([GAP_LOG, path, 'sound-unreadable', detail])
    expect((error as Error).cause).toBe(host)
  })

  it('tells of a failure that is no error object in whatever words it came with, made safe to quote', async () => {
    refuseNextScratch('the disk\u0007 is\u202E full' as unknown as Error)
    const { path, warn, line } = await gapOf(film())
    expect(line).toBe(untold('the disk  is  full.'))
    expect(warn).toHaveBeenCalledExactlyOnceWith(GAP_LOG, path, 'sound-unreadable', 'the disk  is  full', 'the disk\u0007 is\u202E full')
  })

  it('returns the frames and quotes the recognizer when it fails', async () => {
    const failing = film({ recognizer: { exitCode: 1, stderr: 'OfflineRecognizerConfig(...)\nFailed to load the model\n' } })
    const detail = 'the speech recognizer failed (Failed to load the model)'
    const { path, subprocess, warn, line } = await gapOf(failing)
    expect(line).toBe(untold(`${detail}.`))
    expect(soundPrograms(subprocess)).toEqual(['soundProbe', 'extraction', 'recognizer'])
    expect(logged(warn).said).toEqual([GAP_LOG, path, 'recognizer-failed', detail])
    expect((await valueOf({ file_path: 'clip.mp4', frames: 2 }, failing)).untranscribed).toEqual({ reason: 'recognizer-failed', detail })
  })

  it('stops a recognizer that writes more than one call reads, and says so under its own name', async () => {
    const flood = Buffer.alloc(400 * 1024, 'a')
    const { subprocess, line } = await gapOf(film({ recognizer: { stdout: [flood, flood, flood, TRANSCRIPT_LINES] } }))
    expect(line).toBe(untold('its transcript is larger than the 1048576 bytes read_video reads in one call.'))
    expect(subprocess.terminated).toBe(1)
  })

  describe('for want of time', () => {
    useHeldTimers()
    const detail = 'the time this call had ran out first'
    const gone = `${untold(`${detail}.`)} ${WAYS_OUT}`

    /** A read of one frame of the film: its one frame is returned whatever the sound came to. */
    async function oneFrame(ctx: Context, read = () => readVideo(ctx, { file_path: 'clip.mp4', frames: 1 })) {
      const result = await read()
      expect(result.isError).toBe(false)
      expect(result.content.filter(block => block.type === 'image')).toHaveLength(1)
      return text(result)
    }

    it('stops a recognizer still running when the time is up, and returns the frames', async () => {
      const path = await clip()
      const { ctx, subprocess, warn } = await filming(film({ recognizer: endlessUntil(timeUp) }))
      expect(await oneFrame(ctx)).toContain(`with an audio track\n${gone}\n${ONE_FRAME}\n1. 30 s\n</content>`)
      expect(soundPrograms(subprocess)).toEqual(['soundProbe', 'extraction', 'recognizer'])
      // The recognizer was gone before the read returned.
      expect(subprocess.drained).toBe(subprocess.spawns.filter(spec => spec.stdio.stdout === 'pipe').length)
      expect(logged(warn).said).toEqual([GAP_LOG, path, 'out-of-time', detail])
    })

    it('stops waiting behind another transcription when the time is up, and returns the frames', async () => {
      await clip()
      await recordingFile()
      let release = (): void => undefined
      const held = new Promise<void>((resolve) => { release = resolve })
      // The first recognizer, that of the recording, runs until it is let go.
      let recognizers = 0
      const { ctx, subprocess } = await filming(film({ recognizer: () => (++recognizers === 1 ? { holds: held, stdout: [] } : {}) }))
      const recorded = readAudio(ctx, { file_path: 'talk.flac', end: 10 })
      await vi.waitFor(() => { expect(recognizers).toBe(1) })
      const watched = oneFrame(ctx)
      // The sound of the recording was kept, and now that of the video: its read is in line behind the recognizer.
      await soundKept(2)
      timeUp()
      expect(await watched).toContain(`with an audio track\n${gone}\n${ONE_FRAME}\n1. 30 s\n</content>`)
      // The sound of the video was kept, and its recognizer never started.
      expect(subprocess.spawns.filter(isExtraction)).toHaveLength(2)
      expect(recognizers).toBe(1)
      release()
      expect((await recorded).isError).toBe(false)
    })

    it('counts the search for the recognizer in the time of the sound', async () => {
      const path = await clip()
      const { ctx, subprocess, warn } = await filming()
      const find = subprocess.resolveExecutable.bind(subprocess)
      vi.spyOn(subprocess, 'resolveExecutable').mockImplementation((command) => {
        if (command !== 'sherpa-onnx-vad-with-offline-asr') return find(command)
        // A lookup that hangs until it is given up, as the time of the sound runs out.
        return new Promise<string>((_resolve, reject) => {
          queueMicrotask(() => {
            timeUp()
            reject(new Error('the lookup was given up'))
          })
        })
      })
      expect(await oneFrame(ctx)).toContain(`with an audio track\n${gone}\n${ONE_FRAME}\n1. 30 s\n</content>`)
      expect(soundPrograms(subprocess)).toEqual([])
      expect(scratchCount()).toBe(0)
      // A recognizer that was not found in time is not one that is missing.
      expect(logged(warn).said).toEqual([GAP_LOG, path, 'out-of-time', detail])
    })

    it.each([0, 2_000])('starts nothing for the sound in a call whose time for it is over by %s ms, and returns the frames', async (overMs) => {
      await clip()
      const { ctx, subprocess } = await filming()
      const said = await withNoTimeLeft(subprocess, overMs, () => oneFrame(ctx))
      expect(said).toContain(`with an audio track\n${gone}\n${ONE_FRAME}\n1. 30 s\n</content>`)
      expect(soundPrograms(subprocess)).toEqual([])
      expect(scratchCount()).toBe(0)
      // Not even the recognizer was looked for: ffprobe, ffmpeg and prlimit are all the host was asked about.
      expect(subprocess.lookups).toBe(3)
    })

    it('gives the reason a transcription stopped for, though the time runs out while its scratch file is removed', async () => {
      const path = await clip()
      const complaint = 'Error while decoding stream #0:1: Invalid data found when processing input'
      const { ctx, warn } = await filming(film({ extraction: { exitCode: 183, stderr: `${complaint}\n` } }))
      duringNextRemoval(timeUp)
      const told = `its sound could not be decoded (${complaint})`
      expect(await oneFrame(ctx)).toContain(`with an audio track\n${untold(`${told}.`)}\n${ONE_FRAME}\n1. 30 s\n</content>`)
      expect(logged(warn).said).toEqual([GAP_LOG, path, 'sound-unreadable', told])
    })

    it('names the reason in the value', async () => {
      await clip()
      const { ctx, subprocess } = await setup({ toolMode: 'code', toolFs: SPEECH })
      vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
      subprocess.handler = film({ recognizer: endlessUntil(timeUp) })
      const runtime = ctx.codeRuntime as FakeRuntime
      runtime.behavior = async request => ({ logs: [], value: await request.bindings[0]!.functions.read_video!({ file_path: 'clip.mp4', frames: 1 }) })
      const run = { code: 'return await tools.read_video(args)', description: 'Watch a clip' }
      const result = await call(ctx, RUN_CODE_NAME, run, agentOn('vision-model'))
      const value = JSON.parse(text(result).slice(text(result).indexOf('{'))) as Partial<VideoReadValue>
      expect(value.untranscribed).toEqual({ reason: 'out-of-time', detail })
    })
  })

  describe('when the file gives no sound from the start of the range on', () => {
    /** What ffprobe says of the film when its container states no length: a recording made to a pipe. */
    const unstated = JSON.stringify({
      programs: [],
      streams: [
        { codec_name: 'h264', codec_type: 'video', width: 640, height: 360, avg_frame_rate: '25/1' },
        { codec_name: 'aac', codec_type: 'audio', sample_rate: '48000', channels: 2 },
      ],
      format: { start_time: '0.000000' },
    })
    const none = { range: { startSeconds: 45, endSeconds: 60 }, segments: [], noSoundFrom: 45 }

    it.each([
      ['states how long it runs', {}],
      ['states no length', { soundProbe: { stdout: [unstated] } }],
    ])('says so as what the file holds, not as a failure, when the file %s', async (_stated, script) => {
      await clip()
      // Forty seconds of sound under a minute of pictures, and a range that starts past them.
      const { ctx, subprocess, warn } = await filming(film(script, undefined, 40))
      const result = await readVideo(ctx, { file_path: 'clip.mp4', start: 45, frames: 2 })
      expect(result.isError).toBe(false)
      expect(text(result)).toContain([
        'No speech was found from 45 s to 60 s.',
        'The file gave no sound from 45 s to 60 s: its sound track has none there, or the file is cut short.',
        framesFollow(2),
      ].join('\n'))
      // Nothing to write down, so no recognizer; nothing failed, so nothing is logged.
      expect(soundPrograms(subprocess)).toEqual(['soundProbe', 'extraction'])
      expect(warn).not.toHaveBeenCalled()
      const value = await valueOf({ file_path: 'clip.mp4', start: 45, frames: 2 }, film(script, undefined, 40))
      expect(value.transcript).toEqual(none)
      expect(value).not.toHaveProperty('untranscribed')
    })

    describe('as the time of the call runs out', () => {
      useHeldTimers()

      it('still says so, when the time runs out while the scratch file of the sound is removed', async () => {
        await clip()
        // A file that states no length gives no sound by ending the extraction with nothing, which stops the read.
        const { ctx, warn } = await filming(film({ soundProbe: { stdout: [unstated] } }, undefined, 40))
        duringNextRemoval(timeUp)
        const result = await readVideo(ctx, { file_path: 'clip.mp4', start: 45, frames: 2 })
        expect(result.isError).toBe(false)
        expect(text(result)).toContain([
          'No speech was found from 45 s to 60 s.',
          'The file gave no sound from 45 s to 60 s: its sound track has none there, or the file is cut short.',
          framesFollow(2),
        ].join('\n'))
        expect(text(result)).not.toContain('not transcribed')
        expect(warn).not.toHaveBeenCalled()
      })
    })
  })

  it.each([
    ['its sound is got out of the file', 'extraction', ['soundProbe', 'extraction']],
    ['the recognizer runs', 'recognizer', ['soundProbe', 'extraction', 'recognizer']],
  ] as const)('is cancelled with its call while %s: a cancelled read returns no frames', async (_step, program, started) => {
    await clip()
    const controller = new AbortController()
    const { ctx, subprocess, warn } = await filming(film({ [program]: endlessUntil(() => { controller.abort() }) }))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }, undefined, controller.signal)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(ABORTED)
    expect(result.content.every(block => block.type === 'text')).toBe(true)
    expect(soundPrograms(subprocess)).toEqual(started)
    // A cancelled call is not a transcription that failed.
    expect(warn).not.toHaveBeenCalled()
  })

  it('is cancelled with its call while it waits behind another transcription', async () => {
    await clip()
    await recordingFile()
    const controller = new AbortController()
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    let recognizers = 0
    const { ctx, subprocess, warn } = await filming(film({ recognizer: () => (++recognizers === 1 ? { holds: held, stdout: [] } : {}) }))
    const recorded = readAudio(ctx, { file_path: 'talk.flac', end: 10 })
    await vi.waitFor(() => { expect(recognizers).toBe(1) })
    const watched = readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }, undefined, controller.signal)
    await soundKept(2)
    controller.abort()
    const result = await watched
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(ABORTED)
    expect(subprocess.spawns.filter(isExtraction)).toHaveLength(2)
    expect(recognizers).toBe(1)
    expect(warn).not.toHaveBeenCalled()
    release()
    expect((await recorded).isError).toBe(false)
  })

  it('is cancelled with its call while the recognizer is looked for', async () => {
    await clip()
    const controller = new AbortController()
    const { ctx, subprocess, warn } = await filming()
    const find = subprocess.resolveExecutable.bind(subprocess)
    vi.spyOn(subprocess, 'resolveExecutable').mockImplementation((command) => {
      if (command !== 'sherpa-onnx-vad-with-offline-asr') return find(command)
      controller.abort()
      return Promise.reject(new Error('the lookup was cancelled'))
    })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }, undefined, controller.signal)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(ABORTED)
    expect(soundPrograms(subprocess)).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('the time of the frames where the deployment transcribes', () => {
  useHeldTimers()

  it.each([
    ['a read that goes on to the sound', { frames: 2 }],
    ['a read told to leave the sound alone', { frames: 2, transcript: false }],
    ['a read of a single instant', { start: 5, end: 5 }],
  ])('stops a frame that never ends when that time is up, however much longer the tool has: %s', async (_read, args) => {
    await clip()
    let grabbed = 0
    const hung = grabs(() => {
      grabbed += 1
      return endlessUntil(frameTimeUp)()
    })
    const { ctx, subprocess, warn } = await filming(film({}, hung))
    // The tool has seven minutes in this deployment, five of them for the sound.
    expect(ctx.tools.get('read_video')?.timeoutMs).toBe(TOOL_TIMEOUT_MS)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', ...args })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(ABORTED)
    expect(result.content.every(block => block.type === 'text')).toBe(true)
    // The first frame was the last program of the call.
    expect(grabbed).toBe(1)
    expect(soundPrograms(subprocess)).toEqual([])
    expect(warn).not.toHaveBeenCalled()
    // And the turn is free: the next read gets its frames.
    subprocess.handler = film()
    expect((await readVideo(ctx, { file_path: 'clip.mp4', frames: 1, transcript: false })).isError).toBe(false)
  })

  it('counts the wait for its turn in that time', async () => {
    await clip()
    await recordingFile()
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    // The sound of a recording is being got out of its file, which holds the turn of ffprobe and ffmpeg.
    const { ctx, subprocess } = await filming(film({ extraction: { holds: held, stdout: [] } }))
    const recorded = readAudio(ctx, { file_path: 'talk.flac', end: 10 })
    await vi.waitFor(() => { expect(subprocess.spawns.filter(isExtraction)).toHaveLength(1) })
    const looked = subprocess.lookups
    const watched = readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    // Once its programs are found the read asks for its turn, with nothing else to wait for in between.
    await vi.waitFor(() => { expect(subprocess.lookups).toBe(looked + 3) })
    await new Promise((resolve) => { setImmediate(resolve) })
    const started = subprocess.spawns.length
    frameTimeUp()
    const result = await watched
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(ABORTED)
    // It never ran a program of its own, and the recording goes on as if it had never asked.
    expect(subprocess.spawns).toHaveLength(started)
    release()
    expect((await recorded).isError).toBe(false)
  })
})

describe('how read_video registers where the deployment transcribes', () => {
  it('declares the argument, says what it does with the sound, and adds the time of a transcription to its own', async () => {
    const { ctx } = await filming()
    const tool = ctx.tools.get('read_video')
    expect(tool?.description).toContain(
      'each read says which. What is said in the range is transcribed and listed with the frames by time, for ranges of up to 600 seconds; '
      + 'read_audio transcribes longer ones. Start with the whole video,',
    )
    const schema = ctx.tools.schemas().find(candidate => candidate.name === 'read_video')
    expect(JSON.stringify(schema)).toContain('"transcript":{"type":"boolean","description":"Whether to transcribe what is said in the range. Defaults to true."}')
    expect(tool?.timeoutMs).toBe(VIDEO_TIMEOUT_MS + SPEECH_MIN_TIMEOUT_MS)

    const hourly = await filming(film(), { speechMaxSeconds: 3600 })
    expect(hourly.ctx.tools.get('read_video')?.timeoutMs).toBe(VIDEO_TIMEOUT_MS + 1_800_000)
    expect(hourly.ctx.tools.get('read_video')?.description).toContain('for ranges of up to 3600 seconds')
  })

  it('declares no such argument and reads no sound where the deployment has no recognizer', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = film()
    const tool = ctx.tools.get('read_video')
    expect(tool?.description).toContain('each read says which. Audio is not included. Start with the whole video,')
    expect(JSON.stringify(ctx.tools.schemas().find(candidate => candidate.name === 'read_video'))).not.toContain('transcript')
    expect(tool?.timeoutMs).toBe(VIDEO_TIMEOUT_MS)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
    expect(text(result)).toContain(`60 s, with an audio track (not included)\n${NO_CHANGE}\n${framesFollow(2)}\n1. 15 s\n2. 45 s\n</content>`)
    expect(soundPrograms(subprocess)).toEqual([])
  })
})
