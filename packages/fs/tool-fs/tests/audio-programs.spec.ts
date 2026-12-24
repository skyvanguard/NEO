/**
 * What the programs behind `read_audio` can do wrong, over a scripted
 * subprocess service: a file they refuse, a host without one of them, a
 * recognizer that fails, a scratch file the host will not keep, a call
 * cancelled at each step, and calls that coincide. Whatever happens, the
 * scratch file of the call is removed: `useScratchWatch` checks it after every
 * test here.
 */

import { describe, expect, it, vi } from 'vitest'
import type { SubprocessSpawnSpec } from '@neo/subprocess'
import {
  AUDIO_ABORTED, breakNextScratch, programName, programsRun, readAudio, recording, recordingFile, RECOGNIZER, refuseNextScratch,
  scratchCount, sound, SPEECH, TRANSCRIPT_LINES, useScratchWatch,
} from './read-audio-kit.ts'
import { clip, defaultRun, readVideo, setup, text, useVideoWorkspace } from './read-video-kit.ts'
import type { FakeSubprocess, ScriptedRun } from './read-video-kit.ts'

useVideoWorkspace()
useScratchWatch()

/** What the speech settings of a deployment in these tests add to `SPEECH`. */
interface SpeechSettings {
  speechMaxSeconds?: number
}

/** A deployment with speech recognition set up, whose programs run as scripted. */
async function listening(script: Parameters<typeof recording>[0] = {}, settings: SpeechSettings = {}) {
  const { ctx, subprocess } = await setup({ toolFs: { ...SPEECH, ...settings } })
  subprocess.handler = recording(script)
  return { ctx, subprocess }
}

/** Read a recording with the programs scripted, and expect the read to be refused. */
async function refusal(script: Parameters<typeof recording>[0], name = 'talk.flac', settings: SpeechSettings = {}) {
  const path = await recordingFile(name)
  const { ctx, subprocess } = await listening(script, settings)
  const result = await readAudio(ctx, { file_path: name })
  expect(result.isError).toBe(true)
  return { path, said: text(result), subprocess }
}

describe('refusals from the programs', () => {
  it('reports a file the fixed parser rejects, quoting a bounded, cleaned first line', async () => {
    const stderr = `[flac @ 0x5581] Failed to\u001B[31m find a ${'valid FLAC stream marker in the file '.repeat(12)}\nsecond line\n`
    const { path, said, subprocess } = await refusal({ ffprobe: { exitCode: 1, stderr } })
    expect(said).toContain(`cannot read "${path}" as audio: it is not a readable .flac file ([flac @ 0x5581] Failed to [31m find a valid FLAC stream marker`)
    expect(said).toContain('…)')
    expect(said).not.toContain('second line')
    expect(programsRun(subprocess)).toEqual(['ffprobe'])
  })

  it('reports a file without sound, and a video whose pictures are over the bound', async () => {
    const silent = JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264' }], format: { duration: '4.0' } })
    const mute = await refusal({ ffprobe: { stdout: [silent] } }, 'mute.mp4')
    expect(mute.said).toContain(`cannot read "${mute.path}" as audio: it has no audio track`)
    expect(programsRun(mute.subprocess)).toEqual(['ffprobe'])

    const overAtProbe = await refusal({ ffprobe: { exitCode: 1, stderr: '[h264 @ 0x1] [IMGUTILS @ 0x2] Picture size 20000x20000 exceeds specified max pixel count 9437184\n' } }, 'huge.mp4')
    expect(overAtProbe.said).toContain(`cannot read "${overAtProbe.path}" as audio: its pictures exceed the 9437184 pixel limit for video frames`)

    const overAtDecode = await refusal({ ffmpeg: { exitCode: 1, stderr: 'Picture size 20000x20000 exceeds specified max pixel count 9437184\n' } }, 'wide.mp4')
    expect(overAtDecode.said).toContain(`cannot read "${overAtDecode.path}" as audio: its pictures exceed the 9437184 pixel limit for video frames`)
  })

  it('reports sound that cannot be decoded, with and without a reason', async () => {
    const reasoned = await refusal({ ffmpeg: { exitCode: 1, stderr: '[aist#0:0/flac @ 0x1] Error submitting packet to decoder: Invalid data found\n' } })
    expect(reasoned.said).toContain(`cannot read "${reasoned.path}" as audio: its sound could not be decoded ([aist#0:0/flac @ 0x1] Error submitting packet to decoder: Invalid data found)`)
    // Nothing is transcribed of sound that did not decode to its end.
    expect(programsRun(reasoned.subprocess)).toEqual(['ffprobe', 'ffmpeg'])

    const silent = await refusal({ ffmpeg: { ...sound(30), exitCode: null } })
    expect(silent.said).toMatch(/its sound could not be decoded$/m)
  })

  it('stops an ffmpeg that writes more sound than it was asked for', async () => {
    // Asked for five seconds, it is cut off a second past them and the silence that closes them.
    const { path, said, subprocess } = await refusal({ ffmpeg: sound(6.5) }, 'talk.flac', { speechMaxSeconds: 5 })
    expect(said).toContain(`cannot read "${path}" as audio: more sound came out of it than the 5 s asked for`)
    expect(subprocess.terminated).toBe(1)
    expect(programsRun(subprocess)).toEqual(['ffprobe', 'ffmpeg'])

    // A second more than was asked for is still within what a decoder may add.
    await recordingFile()
    const within = await listening({ ffmpeg: sound(6) }, { speechMaxSeconds: 5 })
    expect((await readAudio(within.ctx, { file_path: 'talk.flac' })).isError).toBe(false)
  })

  it('reports a recognizer that fails by the last thing it said, not by its preamble', async () => {
    const stderr = 'OfflineRecognizerConfig(feat_config=FeatureExtractorConfig(sampling_rate=16000))\nCreating recognizer ...\n/models/parakeet/tokens.txt does not exist\n\n'
    const reasoned = await refusal({ recognizer: { exitCode: 255, stderr } })
    expect(reasoned.said).toContain(`cannot read "${reasoned.path}" as audio: the speech recognizer failed (/models/parakeet/tokens.txt does not exist)`)
    expect(reasoned.said).not.toContain('OfflineRecognizerConfig')
    expect(programsRun(reasoned.subprocess)).toEqual(['ffprobe', 'ffmpeg', 'recognizer'])

    const silent = await refusal({ recognizer: { exitCode: 1 } })
    expect(silent.said).toMatch(/the speech recognizer failed$/m)
  })

  it('stops a recognizer whose output outgrows what one call reads', async () => {
    const flood = Buffer.alloc(400 * 1024, 'a')
    const { path, said, subprocess } = await refusal({ recognizer: { stdout: [flood, flood, flood, TRANSCRIPT_LINES] } })
    expect(said).toContain(`cannot read "${path}" as audio: its transcript is larger than the 1048576 bytes read_audio reads in one call`)
    expect(subprocess.terminated).toBe(1)
  })

  it('reports a program that cannot be started, and a probe that left no readers', async () => {
    const unstartable = await refusal({ recognizer: { throws: new Error('spawn EACCES') } })
    expect(unstartable.said).toContain('read_audio could not run sherpa-onnx-vad-with-offline-asr')

    const path = await recordingFile('other.flac')
    const { ctx, subprocess } = await listening()
    subprocess.dropReaders = true
    const result = await readAudio(ctx, { file_path: 'other.flac' })
    expect(result.isError).toBe(true)
    // Without readers the probe printed nothing that can be read: no sound is known of.
    expect(text(result)).toContain(`cannot read "${path}" as audio: it has no audio track`)
  })
})

describe('a host that will not keep the scratch file', () => {
  const refused = 'read_audio could not keep the sound to transcribe in a scratch file'

  it('reports a scratch file that cannot be made, before any program runs', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening()
    refuseNextScratch(new Error(refused, { cause: new Error('ENOSPC: no space left on device') }))
    const result = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(refused)
    expect(subprocess.spawns).toEqual([])
  })

  it('stops ffmpeg at the first write the host refuses, and transcribes nothing', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening()
    breakNextScratch()
    const result = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(refused)
    expect(text(result)).not.toContain('more sound came out of it')
    expect(subprocess.terminated).toBe(1)
    expect(programsRun(subprocess)).toEqual(['ffprobe', 'ffmpeg'])
  })
})

describe('a host without one of the programs', () => {
  it.each([
    ['ffprobe', 'ffmpeg and ffprobe were not found on the host; install ffmpeg to read audio'],
    ['ffmpeg', 'ffmpeg and ffprobe were not found on the host; install ffmpeg to read audio'],
    ['sherpa-onnx-vad-with-offline-asr', 'the speech recognizer "sherpa-onnx-vad-with-offline-asr" was not found on the host'],
  ])('says what is missing without %s', async (program, message) => {
    const path = await recordingFile()
    const { ctx, subprocess } = await listening()
    subprocess.missing.add(program)
    const result = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(`cannot read "${path}" as audio: ${message}`)
    expect(subprocess.spawns).toEqual([])
    // Nothing is kept for a read that cannot be done.
    expect(scratchCount()).toBe(0)
  })

  it('runs the programs without an address-space cap where the host has no prlimit', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening()
    subprocess.missing.add('prlimit')
    expect((await readAudio(ctx, { file_path: 'talk.flac' })).isError).toBe(false)
    expect(subprocess.spawns.map(spec => spec.argv[0])).toEqual(['/usr/bin/ffprobe', '/usr/bin/ffmpeg', RECOGNIZER])
  })

  it('takes the recognizer the deployment names', async () => {
    await recordingFile()
    const { ctx, subprocess } = await setup({ toolFs: { ...SPEECH, speechProgram: 'my-recognizer' } })
    const healthy = recording()
    subprocess.handler = spec => (spec.argv[0] === '/usr/bin/my-recognizer' ? { stdout: [TRANSCRIPT_LINES] } : healthy(spec))
    expect((await readAudio(ctx, { file_path: 'talk.flac' })).isError).toBe(false)

    subprocess.missing.add('my-recognizer')
    expect(text(await readAudio(ctx, { file_path: 'talk.flac' }))).toContain('the speech recognizer "my-recognizer" was not found on the host')
  })
})

describe('cancellation', () => {
  it('reports a lookup that fails because the call was cancelled as a cancellation, not as a missing program', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening()
    const controller = new AbortController()
    subprocess.resolveExecutable = (command) => {
      if (!command.startsWith('sherpa')) return Promise.resolve(`/usr/bin/${command}`)
      controller.abort()
      return Promise.reject(new Error('the lookup was aborted'))
    }
    const result = await readAudio(ctx, { file_path: 'talk.flac' }, controller.signal)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(AUDIO_ABORTED)
    expect(text(result)).not.toContain('not found on the host')
    expect(subprocess.spawns).toEqual([])
  })

  it.each(['ffprobe', 'ffmpeg', 'recognizer'] as const)('starts nothing after a call cancelled while %s runs', async (program) => {
    await recordingFile()
    const controller = new AbortController()
    const cancelling: ScriptedRun = { beforeExit: () => { controller.abort() }, exitCode: null }
    const { ctx, subprocess } = await listening({ [program]: (spec: SubprocessSpawnSpec) => ({ ...recording()(spec), ...cancelling }) })
    const result = await readAudio(ctx, { file_path: 'talk.flac' }, controller.signal)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(AUDIO_ABORTED)
    expect(programsRun(subprocess).at(-1)).toBe(program)
    // The file made for the call is removed although the call was cancelled: the watch checks it.
    expect(scratchCount()).toBe(1)
  })
})

describe('calls that coincide', () => {
  /** How many recognizers have been started. */
  const recognizers = (subprocess: FakeSubprocess): number => programsRun(subprocess).filter(name => name === 'recognizer').length

  /** A recognizer that runs until released. */
  function heldRecognizer() {
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    let isFirst = true
    const recognizer = (spec: SubprocessSpawnSpec): ScriptedRun => {
      const run = recording()(spec)
      if (!isFirst) return run
      isFirst = false
      return { ...run, holds: held }
    }
    return { recognizer, release: () => { release() } }
  }

  it('transcribes one recording at a time, while the next one is already being extracted', async () => {
    await recordingFile()
    const { recognizer, release } = heldRecognizer()
    const { ctx, subprocess } = await listening({ recognizer })
    const first = readAudio(ctx, { file_path: 'talk.flac' })
    await vi.waitFor(() => { expect(recognizers(subprocess)).toBe(1) })
    const second = readAudio(ctx, { file_path: 'talk.flac', start: 30 })
    try {
      // The second call's sound is extracted meanwhile; its transcription waits for the first to end.
      await vi.waitFor(() => { expect(programsRun(subprocess).filter(name => name === 'ffmpeg')).toHaveLength(2) })
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(recognizers(subprocess)).toBe(1)
    } finally {
      // The line outlives a test: a held program would block every test after this one.
      release()
    }
    expect((await first).isError).toBe(false)
    expect((await second).isError).toBe(false)
    expect(recognizers(subprocess)).toBe(2)
    // Each call kept its sound in a file of its own.
    const scratchFiles = subprocess.spawns.filter(spec => programName(spec) === 'recognizer').map(spec => spec.argv.at(-1))
    expect(new Set(scratchFiles).size).toBe(2)
  })

  it('lets a call cancelled while it waits to transcribe give up at once, and removes its scratch file', async () => {
    await recordingFile()
    const { recognizer, release } = heldRecognizer()
    const { ctx, subprocess } = await listening({ recognizer })
    const first = readAudio(ctx, { file_path: 'talk.flac' })
    await vi.waitFor(() => { expect(recognizers(subprocess)).toBe(1) })
    const controller = new AbortController()
    const second = readAudio(ctx, { file_path: 'talk.flac' }, controller.signal)
    try {
      await vi.waitFor(() => { expect(programsRun(subprocess).filter(name => name === 'ffmpeg')).toHaveLength(2) })
      controller.abort()
      const cancelled = await second
      expect(cancelled.isError).toBe(true)
      expect(text(cancelled)).toContain(AUDIO_ABORTED)
      expect(recognizers(subprocess)).toBe(1)
    } finally {
      release()
    }
    expect((await first).isError).toBe(false)
    expect(scratchCount()).toBe(2)
  })

  it('does not keep the read of a video waiting behind a transcription', async () => {
    await recordingFile()
    await clip()
    const { recognizer, release } = heldRecognizer()
    const { ctx, subprocess } = await listening()
    const audio = recording({ recognizer })
    // The video's programs are told apart by the file they are started on.
    subprocess.handler = spec => (spec.argv.some(argument => argument.endsWith('clip.mp4')) ? defaultRun(spec) : audio(spec))
    let isHeard = false
    const heard = readAudio(ctx, { file_path: 'talk.flac' }).then((result) => {
      isHeard = true
      return result
    })
    await vi.waitFor(() => { expect(recognizers(subprocess)).toBe(1) })
    try {
      const watched = await readVideo(ctx, { file_path: 'clip.mp4', frames: 2 })
      expect(watched.isError).toBe(false)
      expect(isHeard).toBe(false)
    } finally {
      release()
    }
    expect((await heard).isError).toBe(false)
  })

  it('keeps the programs that parse files one at a time across both tools', async () => {
    await recordingFile()
    await clip()
    const { ctx, subprocess } = await listening()
    const audio = recording()
    const parsing = { now: 0, most: 0 }
    subprocess.handler = (spec) => {
      const isVideo = spec.argv.some(argument => argument.endsWith('clip.mp4'))
      const run = isVideo ? defaultRun(spec) : audio(spec)
      if (!isVideo && programName(spec) === 'recognizer') return run
      parsing.now += 1
      parsing.most = Math.max(parsing.most, parsing.now)
      return { ...run, beforeExit: () => { parsing.now -= 1 } }
    }
    const results = await Promise.all([
      readVideo(ctx, { file_path: 'clip.mp4', frames: 3 }),
      readAudio(ctx, { file_path: 'talk.flac' }),
      readVideo(ctx, { file_path: 'clip.mp4', frames: 2 }),
      readAudio(ctx, { file_path: 'talk.flac', start: 5 }),
    ])
    expect(results.map(result => result.isError)).toEqual([false, false, false, false])
    expect(parsing.most).toBe(1)
  })
})
