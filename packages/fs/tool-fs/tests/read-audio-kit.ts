/**
 * What the specs of the tools that transcribe share on top of the video kit: a
 * recording the scripted subprocess service plays (its probe, the sound ffmpeg
 * decodes and the transcript), the same sound under the pictures of a video, a
 * watch on the scratch files the tools make, and the helper that calls
 * `read_audio`.
 */

import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import type { MockInstance } from 'vitest'
import type { Context } from '@neo/cordis'
import type { SubprocessSpawnSpec } from '@neo/subprocess'
import { SpeechScratch } from '../src/audio-scratch.ts'
import { agentOn, call, defaultRun, programOf, workDir } from './read-video-kit.ts'
import type { ScriptedRun } from './read-video-kit.ts'

/** Where the models are: a whole path on every platform, which `/models` alone is not on Windows. */
const MODELS = resolve('/models')

/** The config of a deployment that set up speech recognition. */
export const SPEECH = { speechModel: join(MODELS, 'parakeet'), speechVadModel: join(MODELS, 'silero_vad.onnx') }

/** The recognizer as the default config names it, where the scripted host has it. */
export const RECOGNIZER = '/usr/bin/sherpa-onnx-vad-with-offline-asr'

/** The arguments the recognizer takes ahead of the file, for `SPEECH` and the default thread count. */
export const RECOGNIZER_ARGS = [
  `--silero-vad-model=${SPEECH.speechVadModel}`, '--silero-vad-threshold=0.1',
  `--tokens=${SPEECH.speechModel}/tokens.txt`, `--encoder=${SPEECH.speechModel}/encoder.int8.onnx`,
  `--decoder=${SPEECH.speechModel}/decoder.int8.onnx`, `--joiner=${SPEECH.speechModel}/joiner.int8.onnx`,
  '--model-type=nemo_transducer', '--num-threads=4',
]

/** How long the scripted recording runs, in seconds. */
const RECORDED_SECONDS = 90

/** Bytes a second of the sound the recognizer takes: 16 kHz, one channel, 16 bits. */
export const SOUND_BYTES_PER_SECOND = 32_000

/**
 * What a healthy ffprobe prints for a stereo recording.
 * @param lengthSeconds - how long the file says it runs; undefined for a file that states no length.
 * @param codec - the codec of its sound.
 */
export function audioProbe(lengthSeconds: number | undefined, codec = 'flac'): string {
  const duration = lengthSeconds === undefined ? {} : { duration: lengthSeconds.toFixed(6) }
  return JSON.stringify({
    programs: [],
    streams: [{ codec_name: codec, codec_type: 'audio', sample_rate: '44100', channels: 2, ...duration }],
    format: { start_time: '0.000000', ...duration },
  })
}

/** The facts a read of that recording reports. */
export const HEARD = { codec: 'flac', sampleRate: 44100, channels: 2, durationSeconds: RECORDED_SECONDS }

/** What the recognizer prints for it: its own preamble is on stderr, and a line it does not understand is skipped. */
export const TRANSCRIPT_LINES = [
  '0.250 -- 4.500: Buenos días a todos.',
  'vad segment 1 done',
  '5.000 -- 9.750: Empezamos con el informe.',
  '',
].join('\n')

/** The stretches of speech those lines hold, for a read that starts at the beginning. */
export const SEGMENTS = [
  { startSeconds: 0.25, endSeconds: 4.5, text: 'Buenos días a todos.' },
  { startSeconds: 5, endSeconds: 9.75, text: 'Empezamos con el informe.' },
]

export const AUDIO_ABORTED = 'read_audio was aborted before completion (tool timeout or caller cancellation)'

/** The programs a read of a recording runs. */
type ProgramName = 'ffprobe' | 'ffmpeg' | 'recognizer'

/** Which of the programs a spec runs. */
export function programName(spec: SubprocessSpawnSpec): ProgramName {
  const program = programOf(spec) as string
  return program === RECOGNIZER ? 'recognizer' : program.slice('/usr/bin/'.length) as ProgramName
}

/** The number that follows `flag` among the arguments of a spec. */
function numberAfter(spec: SubprocessSpawnSpec, flag: string): number {
  return Number(spec.argv[spec.argv.indexOf(flag) + 1])
}

/**
 * What ffmpeg writes for a stretch that holds `seconds` of a recording: that
 * much sound, and the two seconds of silence that close it.
 */
export function sound(seconds: number): ScriptedRun {
  return { stdout: [Buffer.alloc(Math.round((seconds + 2) * SOUND_BYTES_PER_SECOND))] }
}

/** What a spec does instead of the healthy run: a scripted run, or one worked out from the spec. */
type Scripted = ScriptedRun | ((spec: SubprocessSpawnSpec) => ScriptedRun)

/**
 * A handler for a recording whose programs run healthily, except for those
 * scripted otherwise.
 * @param script - the run of each program that departs from the healthy one.
 * @param lengthSeconds - how long the recording runs, which is also what its probe states.
 */
export function recording(
  script: Partial<Record<ProgramName, Scripted>> = {}, lengthSeconds = RECORDED_SECONDS,
): (spec: SubprocessSpawnSpec) => ScriptedRun {
  const healthy = (spec: SubprocessSpawnSpec): ScriptedRun => {
    switch (programName(spec)) {
      case 'ffprobe': return { stdout: [audioProbe(lengthSeconds)] }
      // As much of the stretch asked for as the recording holds.
      case 'ffmpeg': return sound(Math.max(0, Math.min(numberAfter(spec, '-t'), lengthSeconds - numberAfter(spec, '-ss'))))
      case 'recognizer': return { stdout: [TRANSCRIPT_LINES], stderr: 'OfflineRecognizerConfig(...)\nElapsed seconds: 1.2 s\n' }
    }
  }
  return (spec) => {
    const scripted = script[programName(spec)]
    if (scripted === undefined) return healthy(spec)
    return typeof scripted === 'function' ? scripted(spec) : scripted
  }
}

/** What a healthy ffprobe prints for the one-minute clip of the video kit with a stereo sound track under its pictures. */
const FILM_PROBE = JSON.stringify({
  programs: [],
  streams: [
    { codec_name: 'h264', codec_type: 'video', width: 640, height: 360, avg_frame_rate: '25/1', duration: '60.000000' },
    { codec_name: 'aac', codec_type: 'audio', sample_rate: '48000', channels: 2, duration: '60.000000' },
  ],
  format: { start_time: '0.000000', duration: '60.000000' },
})

/** True when the spec is the ffprobe run that asks what sound a file holds. */
function isSoundProbe(spec: SubprocessSpawnSpec): boolean {
  return programName(spec) === 'ffprobe' && spec.argv.some(arg => arg.includes('sample_rate'))
}

/** True when the spec is the ffmpeg run that decodes a stretch of sound. */
export function isExtraction(spec: SubprocessSpawnSpec): boolean {
  return programName(spec) === 'ffmpeg' && spec.argv.includes('s16le')
}

/** The programs that deal with the sound of a file, by the name a script gives each. */
type SoundProgram = 'soundProbe' | 'extraction' | 'recognizer'

/** Which of the programs that deal with sound a spec runs; undefined for one that deals with pictures. */
export function soundProgram(spec: SubprocessSpawnSpec): SoundProgram | undefined {
  if (programName(spec) === 'recognizer') return 'recognizer'
  if (isExtraction(spec)) return 'extraction'
  return isSoundProbe(spec) ? 'soundProbe' : undefined
}

/**
 * A handler for a video with sound: both probes describe the one-minute clip
 * with a sound track, its sound is decoded and transcribed as a healthy
 * recording's is, and its pictures go as `pictures` plays them, except for the
 * programs scripted otherwise.
 * @param script - the run of each program that deals with sound and departs from the healthy one.
 * @param pictures - what the programs that deal with pictures do; a healthy clip unless told otherwise.
 * @param soundSeconds - how long the sound track runs.
 */
export function film(
  script: Partial<Record<SoundProgram, Scripted>> = {},
  pictures: (spec: SubprocessSpawnSpec) => ScriptedRun = defaultRun,
  soundSeconds = 60,
): (spec: SubprocessSpawnSpec) => ScriptedRun {
  const healthy = recording({}, soundSeconds)
  return (spec) => {
    const program = soundProgram(spec)
    // The probe of the pictures finds the sound track as well.
    const isProbe = programName(spec) === 'ffprobe' && spec.argv.includes('json')
    if (program === undefined) return isProbe ? { stdout: [FILM_PROBE] } : pictures(spec)
    const scripted = script[program]
    if (scripted !== undefined) return typeof scripted === 'function' ? scripted(spec) : scripted
    return program === 'soundProbe' ? { stdout: [FILM_PROBE] } : healthy(spec)
  }
}

/** The programs spawned so far, by name and in order. */
export function programsRun(subprocess: { spawns: SubprocessSpawnSpec[] }): ProgramName[] {
  return subprocess.spawns.map(programName)
}

/** The scratch files made since the test began. */
let opened: Promise<SpeechScratch>[] = []

/** The watch on every scratch file being completed since the test began. */
let completions: MockInstance<SpeechScratch['finish']> | undefined

/** What happens to the next scratch file on its way to the read that asked for it. */
let mishap: ((made: SpeechScratch) => Promise<SpeechScratch>) | undefined

/**
 * Watch the scratch files of every test in the file, and check after each
 * that none of them is left: whatever a read comes to, it removes its own.
 */
export function useScratchWatch(): void {
  beforeEach(() => {
    opened = []
    mishap = undefined
    const open = SpeechScratch.open.bind(SpeechScratch)
    vi.spyOn(SpeechScratch, 'open').mockImplementation((maxSeconds, tool) => {
      const made = open(maxSeconds, tool)
      opened.push(made)
      const befalls = mishap
      mishap = undefined
      return befalls === undefined ? made : made.then(befalls)
    })
    completions = vi.spyOn(SpeechScratch.prototype, 'finish')
  })
  afterEach(async () => {
    try {
      // One that could not be made left nothing to look for.
      const made = (await Promise.allSettled(opened)).flatMap(outcome => outcome.status === 'fulfilled' ? [outcome.value] : [])
      for (const scratch of made) expect(existsSync(scratch.path)).toBe(false)
    } finally {
      vi.restoreAllMocks()
    }
  })
}

/** How many scratch files the test has asked for so far. */
export function scratchCount(): number {
  return opened.length
}

/**
 * Wait until `count` stretches of sound have been kept since the test began,
 * and until the read that kept the last of them has got to its next wait: its
 * turn among the transcriptions, when another one holds it. A test that goes
 * on from here does so at a known point of the read, whatever the load of the
 * machine.
 * @param count - how many scratch files have to be complete.
 */
export async function soundKept(count: number): Promise<void> {
  await vi.waitFor(() => { expect(completions?.mock.settledResults[count - 1]?.type).toBe('fulfilled') })
  // Everything a read does between keeping its sound and its next wait, it does without yielding to the host.
  await new Promise((resolve) => { setImmediate(resolve) })
}

/** Have the host refuse every write to the next scratch file: it is closed and gone before the read gets it. */
export function breakNextScratch(): void {
  mishap = async (made) => {
    await made.remove()
    return made
  }
}

/** Have the next scratch file fail to be made, with the error the tool gives for that. */
export function refuseNextScratch(error: Error): void {
  mishap = async (made) => {
    await made.remove()
    throw error
  }
}

/**
 * Have something happen while the next scratch file is being removed, ahead of the removal itself.
 * @param then - what happens: the time of the call running out.
 */
export function duringNextRemoval(then: () => void): void {
  const removals = vi.spyOn(SpeechScratch.prototype, 'remove')
  removals.mockImplementation(async function (this: SpeechScratch) {
    // Back to the removal there is, which this one then goes on with.
    removals.mockRestore()
    then()
    await this.remove()
  })
}

/** Call `read_audio`; the calling agent is on a model that takes text only, which is all the tool needs. */
export function readAudio(ctx: Context, args: unknown, signal?: AbortSignal) {
  return call(ctx, 'read_audio', args, agentOn('text-model'), signal)
}

/** Put a file the scripted programs never parse in the workspace. */
export async function recordingFile(name = 'talk.flac'): Promise<string> {
  await writeFile(join(workDir(), name), 'not parsed by these tests')
  return join(workDir(), name)
}
