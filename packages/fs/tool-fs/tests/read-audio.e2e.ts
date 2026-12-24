/**
 * `read_audio` against the host's real ffmpeg and speech recognizer, through
 * the real subprocess and filesystem providers. The recordings are generated
 * here with ffmpeg's built-in sources and encoders, so no binary fixture is
 * checked in; they hold tones, which no recognizer takes for speech.
 *
 * The suite skips itself on a host without ffmpeg or without a recognizer:
 * `SPEECH_MODEL` and `SPEECH_VAD_MODEL` say where its models are, and
 * `SPEECH_PROGRAM` where it is when not on `PATH`. The tests that need words
 * also need `SPEECH_SAMPLE`, a recording of someone speaking, and
 * `SPEECH_SAMPLE_WORD`, a word said in it; the last one needs a live model too
 * (`LLM_API_KEY`, `LLM_BASE_URL`).
 */

import { execFileSync, spawnSync } from 'node:child_process'
import type { ExecFileSyncOptions } from 'node:child_process'
import { copyFile, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@neo/cordis'
import AgentLoop from '@neo/agent-loop'
import { mountAgentLoopTestDependencies } from '@neo/agent-loop-testkit'
import LocalFileSystem from '@neo/fs-local'
import * as FsPolicy from '@neo/fs-observation-policy'
import { CallId, createUserMessage } from '@neo/llm'
import * as LlmPiAi from '@neo/llm-pi-ai'
import { SessionId } from '@neo/session'
import LocalSubprocessRuntime from '@neo/subprocess-local'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime from '@neo/tools'
import * as ToolFs from '@neo/tool-fs'
import { waitForIdle } from './harness.ts'

const PROGRAM = process.env.SPEECH_PROGRAM ?? 'sherpa-onnx-vad-with-offline-asr'
const MODEL = process.env.SPEECH_MODEL
const VAD_MODEL = process.env.SPEECH_VAD_MODEL
const SAMPLE = process.env.SPEECH_SAMPLE
const SAMPLE_WORD = process.env.SPEECH_SAMPLE_WORD

const HAS_FFMPEG = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0
const HAS_RECOGNIZER = MODEL !== undefined && VAD_MODEL !== undefined && spawnSync(PROGRAM, ['--help']).error === undefined
const CAN_LISTEN = HAS_FFMPEG && HAS_RECOGNIZER
const HAS_SAMPLE = CAN_LISTEN && SAMPLE !== undefined && SAMPLE_WORD !== undefined
/** An MP3 can be made here only where ffmpeg was built with an encoder for it. */
const CAN_ENCODE_MP3 = CAN_LISTEN && spawnSync('ffmpeg', ['-hide_banner', '-h', 'encoder=libmp3lame']).stdout.toString().includes('Encoder libmp3lame')

let dir: string
/** Where the scratch files of these reads are made. */
let scratchDir: string
let formerTmpdir: string | undefined
/** The speech sample under its own extension, in the workspace. */
let sampleName = ''

function ffmpeg(...args: string[]): void {
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] })
}

/** What ffmpeg writes to its standard output: a file made this way cannot be given its duration afterwards. */
function ffmpegPiped(...args: string[]): Buffer {
  const options: ExecFileSyncOptions = { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 }
  return execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args, 'pipe:1'], options) as Buffer
}

beforeAll(async () => {
  if (!CAN_LISTEN) return
  dir = await mkdtemp(join(tmpdir(), 'dsh-read-audio-e2e-'))
  scratchDir = await mkdtemp(join(tmpdir(), 'dsh-read-audio-e2e-scratch-'))
  // The harness makes its scratch files in the temporary directory: here, where the tests can count them.
  formerTmpdir = process.env.TMPDIR
  process.env.TMPDIR = scratchDir
  // Twelve seconds of a tone, in three containers.
  const tone = ['-f', 'lavfi', '-i', 'sine=f=440:r=44100:d=12']
  ffmpeg(...tone, '-c:a', 'pcm_s16le', 'tone.wav')
  ffmpeg(...tone, '-c:a', 'flac', 'tone.flac')
  ffmpeg(...tone, '-c:a', 'aac', 'tone.m4a')
  // The first two fifths of that file, as a copy that was interrupted leaves it: it still says twelve seconds.
  const whole = await readFile(join(dir, 'tone.flac'))
  await writeFile(join(dir, 'cut.flac'), whole.subarray(0, Math.floor(whole.length * 0.4)))
  // The same as a recorder that writes to a pipe leaves it: it states no duration. (Uncompressed sound would still
  // have one worked out from its size.)
  await writeFile(join(dir, 'streamed.mkv'), ffmpegPiped(...tone, '-c:a', 'flac', '-f', 'matroska'))
  // A video with that sound, and one without any.
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=12', ...tone, '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'aac', 'film.mp4')
  ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=3', '-c:v', 'mpeg4', '-q:v', '5', 'mute.mkv')
  // Thirty seconds of video whose sound, those twelve seconds, starts at the fifteenth.
  ffmpeg(
    '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=30', '-itsoffset', '15', ...tone,
    '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'pcm_s16le', 'gap.mkv',
  )
  // An MP3 of varying bit rate without the header that states its length: quiet, then loud, so that the bit rate of
  // its start says little about the whole.
  if (CAN_ENCODE_MP3) {
    ffmpeg(
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono:d=4', '-f', 'lavfi', '-i', 'anoisesrc=r=44100:c=pink:d=8',
      '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1', '-c:a', 'libmp3lame', '-q:a', '6', '-write_xing', '0', 'bare.mp3',
    )
  }
  await writeFile(join(dir, 'playlist.mp3'), '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nfile:///etc/hostname\n#EXT-X-ENDLIST\n')
  if (SAMPLE === undefined) return
  sampleName = `talk${extname(SAMPLE).toLowerCase()}`
  await copyFile(SAMPLE, join(dir, sampleName))
  // The first twenty seconds of the sample under a picture, starting five seconds into the video.
  ffmpeg(
    '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=25', '-itsoffset', '5', '-t', '20', '-i', sampleName,
    '-map', '0:v', '-map', '1:a', '-c:v', 'mpeg4', '-q:v', '5', '-c:a', 'pcm_s16le', 'late.mkv',
  )
}, 120_000)

afterAll(async () => {
  if (!CAN_LISTEN) return
  if (formerTmpdir === undefined) delete process.env.TMPDIR
  else process.env.TMPDIR = formerTmpdir
  await rm(dir, { recursive: true, force: true })
  await rm(scratchDir, { recursive: true, force: true })
})

/** What these tests change in the speech settings of their deployment. */
interface SpeechOverrides {
  speechModel?: string
  speechMaxSeconds?: number
}

/** What the deployment of these tests sets for the tool suite. */
function speechConfig(config: SpeechOverrides = {}): ToolFs.Config {
  return { speechProgram: PROGRAM, speechModel: MODEL as string, speechVadModel: VAD_MODEL as string, ...config }
}

async function toolStack(config: SpeechOverrides = {}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime, { mode: 'native' })
  await ctx.plugin(LocalFileSystem, { cwd: dir })
  await ctx.plugin(FsPolicy)
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(ToolFs, speechConfig(config))
  return ctx
}

let callCounter = 0
async function readAudio(ctx: Context, args: unknown) {
  const result = await ctx.tools.execute({
    signal: new AbortController().signal,
    callId: CallId(`audio-e2e-${++callCounter}`),
    name: 'read_audio',
    arguments: args,
    agent: { options: {}, session: { header: { cwd: dir }, requestHeader: () => undefined, append: () => undefined } } as never,
  })
  const text = result.content.filter(block => block.type === 'text').map(block => (block as { text: string }).text).join('')
  // Whatever the outcome, the call leaves no scratch file behind. The subprocess provider keeps a directory of its
  // own in the same place.
  expect((await readdir(scratchDir)).filter(name => name.startsWith('neo-read-audio-'))).toEqual([])
  return { isError: result.isError, text }
}

/** The second each line of a transcript starts at. */
function lineStarts(text: string): number[] {
  return [...text.matchAll(/^\[(\d+(?:\.\d+)?)\] /gm)].map(match => Number(match[1]))
}

describe.skipIf(!CAN_LISTEN)('read_audio over the real ffmpeg and recognizer', () => {
  it('takes a tone for what it is in every container, and states the facts of the sound', async () => {
    const ctx = await toolStack()
    const wav = await readAudio(ctx, { file_path: 'tone.wav' })
    expect(wav.isError).toBe(false)
    expect(wav.text).toContain('<type>audio</type>\n<content>\npcm_s16le audio, 44100 Hz, mono, 12 s\nNo speech was found from 0 s to 12 s.\n</content>')

    const flac = await readAudio(ctx, { file_path: 'tone.flac' })
    expect(flac.text).toContain('flac audio, 44100 Hz, mono, 12 s\nNo speech was found from 0 s to 12 s.')

    const m4a = await readAudio(ctx, { file_path: 'tone.m4a' })
    expect(m4a.isError).toBe(false)
    // An AAC stream is a few milliseconds longer than what went into it.
    expect(m4a.text).toMatch(/aac audio, 44100 Hz, mono, 12(\.0\d+)? s\nNo speech was found from 0 s to 12(\.0\d+)? s\./)

    const film = await readAudio(ctx, { file_path: 'film.mp4' })
    expect(film.isError).toBe(false)
    expect(film.text).toMatch(/aac audio, 44100 Hz, mono, 12(\.0\d+)? s\nNo speech was found from 0 s to 12(\.0\d+)? s\./)
    await ctx.fiber.dispose()
  }, 120_000)

  it('covers a recording call by call, each from where the last one stopped', async () => {
    const ctx = await toolStack({ speechMaxSeconds: 5 })
    const first = await readAudio(ctx, { file_path: 'tone.wav' })
    expect(first.text).toContain('No speech was found from 0 s to 5 s.\nThe recording goes on past 5 s: call again with start 5 for what follows.')
    const second = await readAudio(ctx, { file_path: 'tone.wav', start: 5 })
    expect(second.text).toContain('No speech was found from 5 s to 10 s.\nThe recording goes on past 10 s: call again with start 10 for what follows.')
    const last = await readAudio(ctx, { file_path: 'tone.wav', start: 10 })
    expect(last.text).toContain('No speech was found from 10 s to 12 s.\n</content>')

    const within = await readAudio(ctx, { file_path: 'tone.wav', start: 2.5, end: 4 })
    expect(within.text).toContain('No speech was found from 2.5 s to 4 s.\n</content>')
    await ctx.fiber.dispose()
  }, 120_000)

  it('finds the end of a recording that states no duration by listening', async () => {
    const ctx = await toolStack({ speechMaxSeconds: 10 })
    const first = await readAudio(ctx, { file_path: 'streamed.mkv' })
    expect(first.isError).toBe(false)
    expect(first.text).toContain('flac audio, 44100 Hz, mono\nNo speech was found from 0 s to 10 s.\nThe recording may go on past 10 s: call again with start 10')
    const rest = await readAudio(ctx, { file_path: 'streamed.mkv', start: 10 })
    expect(rest.text).toMatch(/No speech was found from 10 s to 12(\.0\d*)? s\.\n<\/content>/)
    const beyond = await readAudio(ctx, { file_path: 'streamed.mkv', start: 13 })
    expect(beyond.isError).toBe(true)
    expect(beyond.text).toContain('it holds no sound at or after 13 s')
    await ctx.fiber.dispose()
  }, 120_000)

  it('counts the time before a late sound track as silence, and reads on to the sound', async () => {
    const ctx = await toolStack({ speechMaxSeconds: 10 })
    // Nothing comes out of the file for its first ten seconds. The video says it runs thirty.
    const noSound = (from: number, to: number): string =>
      `The file gave no sound from ${from} s to ${to} s: its sound track has none there, or the file is cut short.`
    const ranged = await readAudio(ctx, { file_path: 'gap.mkv', end: 8 })
    expect(ranged.isError).toBe(false)
    expect(ranged.text).toContain(`No speech was found from 0 s to 8 s.\n${noSound(0, 8)}\n</content>`)
    const first = await readAudio(ctx, { file_path: 'gap.mkv' })
    expect(first.text).toContain([
      'No speech was found from 0 s to 10 s.', noSound(0, 10), 'The recording goes on past 10 s: call again with start 10 for what follows.',
    ].join('\n'))
    // The sound starts at the fifteenth second: this stretch has it to its end, and nothing is missing.
    const second = await readAudio(ctx, { file_path: 'gap.mkv', start: 10 })
    expect(second.text).toContain('No speech was found from 10 s to 20 s.\nThe recording goes on past 20 s: call again with start 20 for what follows.')
    // The sound ends at the twenty-seventh second and the pictures at the thirtieth, which is where the recording does.
    const last = await readAudio(ctx, { file_path: 'gap.mkv', start: 20 })
    expect(last.text).toContain(`No speech was found from 20 s to 30 s.\n${noSound(27, 30)}\n</content>`)
    await ctx.fiber.dispose()
  }, 120_000)

  it('says where the sound of a file cut short stops, and does not pass the rest off as silence', async () => {
    const ctx = await toolStack()
    const cut = await readAudio(ctx, { file_path: 'cut.flac' })
    expect(cut.isError).toBe(false)
    // It still states twelve seconds; about two fifths of them are there.
    expect(cut.text).toContain('flac audio, 44100 Hz, mono, 12 s\n')
    expect(cut.text).toMatch(/\nThe file gave no sound from [3-5](\.\d+)? s to 12 s: its sound track has none there, or the file is cut/)
    expect(cut.text).not.toContain('call again')
    await ctx.fiber.dispose()
  }, 120_000)

  it.skipIf(!CAN_ENCODE_MP3)('reads an MP3 that misstates its length to where its sound runs out', async () => {
    const ctx = await toolStack()
    const whole = await readAudio(ctx, { file_path: 'bare.mp3' })
    expect(whole.isError).toBe(false)
    // Whatever length it states is given as approximate, and the read covers the twelve seconds it really runs.
    expect(whole.text).toMatch(/mp3 audio, 44100 Hz, mono, about \d+(\.\d+)? s\n/)
    expect(whole.text).toMatch(/\nNo speech was found from 0 s to 12(\.\d+)? s\.\n<\/content>/)
    // A start near its real end is listened to, whatever length it states.
    const tail = await readAudio(ctx, { file_path: 'bare.mp3', start: 11 })
    expect(tail.isError).toBe(false)
    expect(tail.text).toMatch(/No speech was found from 11 s to 12(\.\d+)? s\./)
    await ctx.fiber.dispose()
  }, 120_000)

  it('refuses a playlist stored as .mp3, a video without sound, and a start past the end', async () => {
    const ctx = await toolStack()
    const playlist = await readAudio(ctx, { file_path: 'playlist.mp3' })
    expect(playlist.isError).toBe(true)
    expect(playlist.text).toContain('it is not a readable .mp3 file')

    const mute = await readAudio(ctx, { file_path: 'mute.mkv' })
    expect(mute.isError).toBe(true)
    expect(mute.text).toContain('as audio: it has no audio track')

    const late = await readAudio(ctx, { file_path: 'tone.wav', start: 30 })
    expect(late.isError).toBe(true)
    expect(late.text).toContain('start (30 s) is at or past its end (12 s)')
    await ctx.fiber.dispose()
  }, 120_000)

  it('says what the recognizer said when its model is not where the deployment says', async () => {
    const ctx = await toolStack({ speechModel: join(dir, 'no-such-model') })
    const result = await readAudio(ctx, { file_path: 'tone.wav' })
    expect(result.isError).toBe(true)
    expect(result.text).toMatch(/as audio: the speech recognizer failed \(.+\)/)
    await ctx.fiber.dispose()
  }, 120_000)
})

describe.skipIf(!HAS_SAMPLE)('read_audio over someone speaking', () => {
  it('writes down what is said, and keeps the clock of a video whose sound starts late', async () => {
    const ctx = await toolStack()
    const plain = await readAudio(ctx, { file_path: sampleName, end: 20 })
    expect(plain.isError).toBe(false)
    expect(plain.text.toLowerCase()).toContain((SAMPLE_WORD as string).toLowerCase())
    const starts = lineStarts(plain.text)
    expect(starts.length).toBeGreaterThan(0)

    // The same words five seconds into a video: every line five seconds later, as a frame of that second would show.
    const late = await readAudio(ctx, { file_path: 'late.mkv' })
    expect(late.isError).toBe(false)
    const lateStarts = lineStarts(late.text)
    expect(lateStarts.length).toBeGreaterThan(0)
    expect(lateStarts[0]! - starts[0]!).toBeGreaterThan(4.5)
    expect(lateStarts[0]! - starts[0]!).toBeLessThan(5.5)

    // A read that starts part way counts from the start of the recording, not from where it started.
    const partial = await readAudio(ctx, { file_path: 'late.mkv', start: 4, end: 25 })
    expect(Math.abs(lineStarts(partial.text)[0]! - lateStarts[0]!)).toBeLessThan(0.5)
    await ctx.fiber.dispose()
  }, 300_000)
})

describe.skipIf(!HAS_SAMPLE || !process.env.LLM_API_KEY)('read_audio with a live model', () => {
  it('lets the model say what a recording says', async () => {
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
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(ToolFs, speechConfig())
    const agent = ctx.agentLoop.create(SessionId('read-audio-e2e'), { provider: 'neo-default-route', model: 'neo-default-model' })

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: `The file ${sampleName} is in your working directory. Listen to its first twenty seconds and quote, word for word, the first sentence said in it.` }],
      source: { kind: 'user' },
    }))
    await waitForIdle(ctx, agent)

    const events = [...agent.session.events]
    expect(events.filter(event => event.type === 'tool/call').map(event => event.data.name)).toContain('read_audio')
    const answer = events
      .filter(event => event.type === 'assistant/message')
      .flatMap(event => event.data.message.content.filter(block => block.type === 'text').map(block => block.text))
      .at(-1)
    expect(answer?.toLowerCase()).toContain((SAMPLE_WORD as string).toLowerCase())
    await ctx.fiber.dispose()
  }, 300_000)
})
