/**
 * The `read_audio` tool over the REAL local filesystem, with a scripted
 * subprocess service standing in for ffprobe, ffmpeg and the speech
 * recognizer: argument validation, the gates that run before any process, the
 * exact argv handed to each program, the stretch one call covers, and how the
 * tool registers. `audio-programs.spec.ts` covers what the programs can do
 * wrong, `audio-scratch.spec.ts` the file the sound is kept in, and
 * `audio-transcript.spec.ts` the pure helpers.
 */

import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@neo/cordis'
import { CallId } from '@neo/llm'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime, { RUN_CODE_NAME } from '@neo/tools'
import LocalFileSystem from '@neo/fs-local'
import * as ToolFs from '@neo/tool-fs'
import {
  AUDIO_DEFAULT_MAX_SECONDS, AUDIO_DEFAULT_THREADS, AUDIO_MAX_SECONDS, audioDemuxerForPath, formatAudioReadOutput,
} from '../src/read-audio.ts'
import { SPEECH_MIN_TIMEOUT_MS } from '../src/audio-speech.ts'
import { VIDEO_MAX_PIXELS } from '../src/read-video.ts'
import {
  audioProbe, HEARD, programName, programsRun, readAudio, RECOGNIZER, RECOGNIZER_ARGS, recording, recordingFile, scratchCount, SEGMENTS,
  sound, SOUND_BYTES_PER_SECOND, SPEECH, TRANSCRIPT_LINES, useScratchWatch,
} from './read-audio-kit.ts'
import {
  agentOn, call, clip, CONFINED, defaultRun, FakeSubprocess, PROBE_JSON, readVideo, setup, testToolSignal, text, useVideoWorkspace, workDir,
} from './read-video-kit.ts'
import type { FakeRuntime } from './read-video-kit.ts'

useVideoWorkspace()
useScratchWatch()

/** A deployment with speech recognition set up, playing a healthy recording unless told otherwise. */
async function listening(config: { speechThreads?: number; speechMaxSeconds?: number } = {}, lengthSeconds?: number) {
  const { ctx, subprocess } = await setup({ toolFs: { ...SPEECH, ...config } })
  subprocess.handler = recording({}, lengthSeconds)
  return { ctx, subprocess }
}

/** The arguments ffmpeg was given for the stretch to extract: where it starts and the most it lasts. */
function stretches(subprocess: FakeSubprocess): string[][] {
  return subprocess.spawns
    .filter(spec => programName(spec) === 'ffmpeg')
    .map(spec => [spec.argv[spec.argv.indexOf('-ss') + 1] as string, spec.argv[spec.argv.indexOf('-t') + 1] as string])
}

describe('audioDemuxerForPath', () => {
  it('fixes one container parser per extension, case-insensitively, and rejects everything else', () => {
    expect(audioDemuxerForPath('a.mp3')).toBe('mp3')
    expect(audioDemuxerForPath('a.WAV')).toBe('wav')
    expect(audioDemuxerForPath('a.flac')).toBe('flac')
    expect(['a.ogg', 'a.oga', 'a.Opus'].map(audioDemuxerForPath)).toEqual(['ogg', 'ogg', 'ogg'])
    expect(audioDemuxerForPath('dir/voice.m4a')).toBe('mov')
    expect(audioDemuxerForPath('a.aac')).toBe('aac')
    expect(['a.mp4', 'a.m4v', 'a.mov', 'a.mkv', 'a.webm', 'a.avi'].map(audioDemuxerForPath)).toEqual(['mov', 'mov', 'mov', 'matroska', 'matroska', 'avi'])
    expect(audioDemuxerForPath('playlist.m3u8')).toBeUndefined()
    expect(audioDemuxerForPath('a.wma')).toBeUndefined()
    expect(audioDemuxerForPath('mp3')).toBeUndefined()
  })
})

describe('formatAudioReadOutput', () => {
  const range = { startSeconds: 0, endSeconds: 9.75 }

  it('states the facts of the sound, then what is said, each line at the second it starts', () => {
    expect(formatAudioReadOutput({ path: '/w/talk.flac', audio: HEARD, range, segments: SEGMENTS })).toBe([
      '<path>/w/talk.flac</path>',
      '<type>audio</type>',
      '<content>',
      'flac audio, 44100 Hz, stereo, 90 s',
      'What is said from 0 s to 9.75 s, each line at the second it starts:',
      '[0.3] Buenos días a todos.',
      '[5] Empezamos con el informe.',
      '</content>',
    ].join('\n'))
  })

  it('words one channel, many channels, and sound that states next to nothing about itself', () => {
    const said = { range, segments: SEGMENTS }
    expect(formatAudioReadOutput({ path: 'a.wav', audio: { codec: 'pcm_s16le', sampleRate: 16000, channels: 1 }, ...said }))
      .toContain('\npcm_s16le audio, 16000 Hz, mono\n')
    expect(formatAudioReadOutput({ path: 'a.mkv', audio: { codec: 'ac3', channels: 6, durationSeconds: 61.5 }, ...said }))
      .toContain('\nac3 audio, 6 channels, 61.5 s\n')
    expect(formatAudioReadOutput({ path: 'a.aac', audio: { codec: 'unknown' }, ...said })).toContain('\nunknown audio\n')
    // A length that may have been worked out from the bit rate is given as one.
    expect(formatAudioReadOutput({ path: 'a.mp3', audio: { codec: 'mp3', durationSeconds: 227.2, isDurationEstimate: true }, ...said }))
      .toContain('\nmp3 audio, about 227.2 s\n')
  })

  it('says so when nothing is said, and where to go on from when the call stopped short', () => {
    const stretch = { startSeconds: 600, endSeconds: 1200 }
    expect(formatAudioReadOutput({ path: 'a.mp3', audio: { ...HEARD, durationSeconds: 1500 }, range: stretch, segments: [], nextStart: 1200 })).toContain([
      'No speech was found from 600 s to 1200 s.',
      'The recording goes on past 1200 s: call again with start 1200 for what follows.',
      '</content>',
    ].join('\n'))
    // A recording may end right where the call stopped when it states no length, one that cannot be relied on, or one
    // the sound has already outrun.
    const mayGoOn = 'The recording may go on past 1200 s: call again with start 1200 for what follows.'
    for (const audio of [
      { codec: 'mp3' },
      { codec: 'mp3', durationSeconds: 1500, isDurationEstimate: true },
      { codec: 'flac', durationSeconds: 1200 },
      { codec: 'flac', durationSeconds: 300 },
    ]) {
      expect(formatAudioReadOutput({ path: 'a.mp3', audio, range: stretch, segments: [], nextStart: 1200 })).toContain(mayGoOn)
    }
  })

  it('says from where on the file gave no sound, ahead of where to go on from', () => {
    const audio = { ...HEARD, durationSeconds: 1500 }
    const range = { startSeconds: 600, endSeconds: 1200 }
    const segments = [{ startSeconds: 610, endSeconds: 615, text: 'Sigamos.' }]
    expect(formatAudioReadOutput({ path: 'a.mkv', audio, range, segments, noSoundFrom: 840.5 })).toContain([
      'What is said from 600 s to 1200 s, each line at the second it starts:',
      '[610] Sigamos.',
      'The file gave no sound from 840.5 s to 1200 s: its sound track has none there, or the file is cut short.',
      '</content>',
    ].join('\n'))
    expect(formatAudioReadOutput({ path: 'a.mkv', audio, range, segments: [], noSoundFrom: 600, nextStart: 1200 })).toContain([
      'No speech was found from 600 s to 1200 s.',
      'The file gave no sound from 600 s to 1200 s: its sound track has none there, or the file is cut short.',
      'The recording goes on past 1200 s: call again with start 1200 for what follows.',
      '</content>',
    ].join('\n'))
  })
})

describe('read_audio happy path', () => {
  it('keeps the sound in a scratch file, transcribes it and removes the file', async () => {
    const path = await recordingFile()
    const { ctx, subprocess } = await listening()
    // What the recognizer finds in the file it is started on.
    let scratch = Buffer.alloc(0)
    subprocess.handler = recording({
      recognizer: (spec) => {
        scratch = readFileSync(spec.argv.at(-1) as string)
        return { stdout: [TRANSCRIPT_LINES] }
      },
    })
    const result = await readAudio(ctx, { file_path: 'talk.flac' })

    expect(result.isError).toBe(false)
    expect(result.content.map(block => block.type)).toEqual(['text'])
    expect(text(result)).toBe(formatAudioReadOutput({ path, audio: HEARD, range: { startSeconds: 0, endSeconds: 90 }, segments: SEGMENTS }))

    const guards = [
      '-hide_banner', '-v', 'error', '-protocol_whitelist', 'file', '-max_pixels', String(VIDEO_MAX_PIXELS), '-threads', '2', '-f', 'flac',
    ]
    const scratchPath = subprocess.spawns[2]?.argv.at(-1) as string
    expect(subprocess.spawns.map(spec => [...spec.argv])).toEqual([
      [
        ...CONFINED, '/usr/bin/ffprobe', ...guards,
        '-show_entries', 'format=duration,start_time:stream=codec_type,codec_name,sample_rate,channels,duration', '-of', 'json', `file:${path}`,
      ],
      // ffmpeg is asked for the whole bound, whatever the file says of its length, and writes to its own output.
      [
        ...CONFINED, '/usr/bin/ffmpeg', '-nostdin', ...guards, '-ss', '0.000', '-t', '600.000', '-i', `file:${path}`,
        '-map', '0:a:0', '-vn', '-sn', '-dn', '-af', 'aresample=async=1:first_pts=0,apad=pad_dur=2',
        '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
      ],
      // The recognizer reads what ffmpeg decoded, never the file itself, and runs without the address-space cap.
      [RECOGNIZER, ...RECOGNIZER_ARGS, scratchPath],
    ])
    for (const spec of subprocess.spawns) {
      expect(spec.cwd).toBe(workDir())
      expect(spec.stdio.stdin).toBe('ignore')
      expect(spec.signal).toBe(testToolSignal)
    }
    // The file is the harness's own, outside the workspace, and held the stretch and its closing silence as a WAV file.
    expect(scratchPath).toMatch(/neo-read-audio-[\da-f-]{36}\.wav$/)
    expect(scratchPath.startsWith(workDir())).toBe(false)
    expect(scratch.length).toBe(44 + 92 * SOUND_BYTES_PER_SECOND)
    expect(scratch.toString('latin1', 0, 4)).toBe('RIFF')
    expect(scratch.readUInt32LE(40)).toBe(92 * SOUND_BYTES_PER_SECOND)
    expect(scratchCount()).toBe(1)
  })

  it('reads the sound of a video with the parser of its container, and needs no attachment store or image input', async () => {
    const path = await recordingFile('Meeting.MKV')
    const { ctx, subprocess } = await setup({ attachments: false, llm: false, toolFs: { ...SPEECH, speechThreads: 8 } })
    subprocess.handler = recording()
    const result = await readAudio(ctx, { file_path: 'Meeting.MKV' })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain(`<path>${path}</path>`)
    expect(subprocess.spawns[0]?.argv.slice(-7)).toContain('matroska')
    expect(subprocess.spawns[2]?.argv).toContain('--num-threads=8')
  })

  it('says so when the stretch holds no speech', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening()
    subprocess.handler = recording({ recognizer: { stdout: [] } })
    const result = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('flac audio, 44100 Hz, stereo, 90 s\nNo speech was found from 0 s to 90 s.\n</content>')
  })

  it('hands a program the transcript as a value', async () => {
    const path = await recordingFile()
    const { ctx, subprocess } = await setup({ toolMode: 'code', toolFs: SPEECH })
    subprocess.handler = recording()
    const runtime = ctx.codeRuntime as FakeRuntime
    let value: unknown
    runtime.behavior = async (request) => {
      const heard = await request.bindings[0]!.functions.read_audio!({ file_path: 'talk.flac', start: 10, end: 20 })
      value = heard
      return { logs: [], value: heard }
    }
    const result = await call(ctx, RUN_CODE_NAME, { code: 'return await tools.read_audio({ file_path: "talk.flac" })', description: 'Hear the talk' }, agentOn('text-model'))
    expect(result.isError).toBe(false)
    expect(value).toEqual({
      path,
      audio: HEARD,
      range: { startSeconds: 10, endSeconds: 20 },
      segments: [
        { startSeconds: 10.25, endSeconds: 14.5, text: 'Buenos días a todos.' },
        { startSeconds: 15, endSeconds: 19.75, text: 'Empezamos con el informe.' },
      ],
    })
    // Text travels as the value: nothing is forwarded beside it.
    expect(result.additionalContexts ?? []).toEqual([])
  })
})

describe('the stretch one call covers', () => {
  it('stops at its bound and says where to go on from, call after call, to the end', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening({}, 1500)
    const first = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(text(first)).toContain('What is said from 0 s to 600 s, each line at the second it starts:\n[0.3] Buenos días a todos.')
    expect(text(first)).toContain('The recording goes on past 600 s: call again with start 600 for what follows.')

    const second = await readAudio(ctx, { file_path: 'talk.flac', start: 600 })
    // The recognizer counts from the start of what it was given; the transcript counts from the start of the recording.
    expect(text(second)).toContain('What is said from 600 s to 1200 s, each line at the second it starts:\n[600.3] Buenos días a todos.\n[605] Empezamos')
    expect(text(second)).toContain('call again with start 1200 for what follows.')

    const last = await readAudio(ctx, { file_path: 'talk.flac', start: 1200 })
    expect(text(last)).toContain('What is said from 1200 s to 1500 s')
    expect(text(last)).not.toContain('call again')
    expect(stretches(subprocess)).toEqual([['0.000', '600.000'], ['600.000', '600.000'], ['1200.000', '600.000']])
  })

  it('covers the range asked for, within the recording and within its bound', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening({}, 1500)
    const within = await readAudio(ctx, { file_path: 'talk.flac', start: 10.5, end: 20 })
    expect(text(within)).toContain('What is said from 10.5 s to 20 s')
    expect(text(within)).not.toContain('call again')

    const pastTheBound = await readAudio(ctx, { file_path: 'talk.flac', start: 100, end: 800 })
    expect(text(pastTheBound)).toContain('What is said from 100 s to 700 s')
    expect(text(pastTheBound)).toContain('The recording goes on past 700 s: call again with start 700 for what follows.')

    const pastTheEnd = await readAudio(ctx, { file_path: 'talk.flac', start: 1400, end: 5000 })
    expect(text(pastTheEnd)).toContain('What is said from 1400 s to 1500 s')
    expect(text(pastTheEnd)).not.toContain('call again')
    expect(stretches(subprocess)).toEqual([['10.500', '9.500'], ['100.000', '600.000'], ['1400.000', '600.000']])
  })

  it('leaves a sentence still being said at its bound to the next call, which starts at it', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening({}, 1500)
    // The silence that closes the stretch lets the recognizer end the last line past the ten minutes it was given.
    subprocess.handler = recording({ recognizer: { stdout: ['0.250 -- 4.500: Buenos días a todos.\n583.878 -- 601.300: En esta lanzadera de traslado\n'] } }, 1500)
    const result = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(text(result)).toContain([
      'What is said from 0 s to 583.878 s, each line at the second it starts:',
      '[0.3] Buenos días a todos.',
      'The recording goes on past 583.878 s: call again with start 583.878 for what follows.',
      '</content>',
    ].join('\n'))

    // Asked for a range of its own, the call covers that range to its end.
    const ranged = await readAudio(ctx, { file_path: 'talk.flac', end: 600 })
    expect(text(ranged)).toContain('What is said from 0 s to 600 s, each line at the second it starts:\n[0.3] Buenos días a todos.\n[583.9] En esta lanzadera de traslado\n</content>')
  })

  it('does not go back for a sentence that fills most of a short stretch', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening({ speechMaxSeconds: 30 })
    subprocess.handler = recording({ recognizer: { stdout: ['2.000 -- 31.900: una sola frase muy larga\n'] } })
    const result = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(text(result)).toContain('What is said from 0 s to 30 s, each line at the second it starts:\n[2] una sola frase muy larga\nThe recording goes on past 30 s: call again with start 30 for what follows.')
  })

  it('takes the bound the deployment sets', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening({ speechMaxSeconds: 30 })
    const result = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(text(result)).toContain('What is said from 0 s to 30 s')
    expect(text(result)).toContain('call again with start 30 for what follows.')
    expect(stretches(subprocess)).toEqual([['0.000', '30.000']])
  })

  it('finds the end by listening when the file states no length', async () => {
    const path = await recordingFile()
    const { ctx, subprocess } = await listening()
    // The recording runs 642.5 seconds and does not say so.
    subprocess.handler = recording({ ffprobe: { stdout: [audioProbe(undefined)] } }, 642.5)
    const first = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(text(first)).toContain('flac audio, 44100 Hz, stereo\nWhat is said from 0 s to 600 s')
    expect(text(first)).toContain('The recording may go on past 600 s: call again with start 600 for what follows.')

    const rest = await readAudio(ctx, { file_path: 'talk.flac', start: 600 })
    expect(text(rest)).toContain('What is said from 600 s to 642.5 s')
    expect(text(rest)).not.toContain('call again')

    const beyond = await readAudio(ctx, { file_path: 'talk.flac', start: 642.5 })
    expect(beyond.isError).toBe(true)
    expect(text(beyond)).toContain(`cannot read "${path}" as audio: it holds no sound at or after 642.5 s`)
    // Nothing is transcribed where nothing was heard.
    expect(programsRun(subprocess).slice(-2)).toEqual(['ffprobe', 'ffmpeg'])
  })

  it('does not send the caller on from a bound the file says is its end', async () => {
    await recordingFile()
    const { ctx } = await listening({}, 600)
    const result = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(text(result)).toContain('What is said from 0 s to 600 s')
    expect(text(result)).not.toContain('call again')
  })

  it('reads an MP3 to where its sound runs out, not to the length it states', async () => {
    const path = await recordingFile('talk.mp3')
    const { ctx, subprocess } = await listening()
    // An MP3 of varying bit rate without a length header: it says 227.2 seconds and runs 300.
    subprocess.handler = recording({ ffprobe: { stdout: [audioProbe(227.2, 'mp3')] } }, 300)
    const whole = await readAudio(ctx, { file_path: 'talk.mp3' })
    expect(whole.isError).toBe(false)
    expect(text(whole)).toContain('mp3 audio, 44100 Hz, stereo, about 227.2 s\nWhat is said from 0 s to 300 s')
    expect(text(whole)).not.toContain('call again')

    // A start past the length it states is listened to like any other.
    const late = await readAudio(ctx, { file_path: 'talk.mp3', start: 250 })
    expect(text(late)).toContain('What is said from 250 s to 300 s')
    const beyond = await readAudio(ctx, { file_path: 'talk.mp3', start: 300 })
    expect(text(beyond)).toContain(`cannot read "${path}" as audio: it holds no sound at or after 300 s`)
    expect(stretches(subprocess)).toEqual([['0.000', '600.000'], ['250.000', '600.000'], ['300.000', '600.000']])
  })

  it('goes on past the length an MP3 states for as long as sound comes out of it', async () => {
    await recordingFile('talk.mp3')
    const { ctx, subprocess } = await listening()
    subprocess.handler = recording({ ffprobe: { stdout: [audioProbe(600, 'mp3')] } }, 900)
    const first = await readAudio(ctx, { file_path: 'talk.mp3' })
    // The file says it ends at the bound. That is an estimate, so the caller is sent on all the same.
    expect(text(first)).toContain('mp3 audio, 44100 Hz, stereo, about 600 s\nWhat is said from 0 s to 600 s')
    expect(text(first)).toContain('The recording may go on past 600 s: call again with start 600 for what follows.')
    const rest = await readAudio(ctx, { file_path: 'talk.mp3', start: 600 })
    expect(text(rest)).toContain('What is said from 600 s to 900 s')
    expect(text(rest)).not.toContain('call again')
  })

  it('counts the time a track of a video holds no sound, where the video runs on, and says the file gave none', async () => {
    await recordingFile('screen.mkv')
    const { ctx, subprocess } = await listening({ speechMaxSeconds: 20 })
    // A minute of video whose sound starts half way: nothing comes out of the stretches before it.
    subprocess.handler = recording({ ffmpeg: sound(0) }, 60)
    const ranged = await readAudio(ctx, { file_path: 'screen.mkv', end: 10 })
    expect(ranged.isError).toBe(false)
    expect(text(ranged)).toContain('No speech was found from 0 s to 10 s.\nThe file gave no sound from 0 s to 10 s: its sound track has none there, or the file is cut short.\n</content>')
    // There was nothing to hand the recognizer, so it was not run.
    expect(programsRun(subprocess)).toEqual(['ffprobe', 'ffmpeg'])

    const bounded = await readAudio(ctx, { file_path: 'screen.mkv' })
    expect(text(bounded)).toContain([
      'No speech was found from 0 s to 20 s.',
      'The file gave no sound from 0 s to 20 s: its sound track has none there, or the file is cut short.',
      'The recording goes on past 20 s: call again with start 20 for what follows.',
    ].join('\n'))

    // Sound that stops ahead of the bound, in a video that goes on, is a hole and not the end.
    subprocess.handler = recording({ ffmpeg: sound(10) }, 60)
    const holed = await readAudio(ctx, { file_path: 'screen.mkv' })
    expect(text(holed)).toContain([
      'What is said from 0 s to 20 s, each line at the second it starts:',
      '[0.3] Buenos días a todos.',
      '[5] Empezamos con el informe.',
      'The file gave no sound from 10 s to 20 s: its sound track has none there, or the file is cut short.',
      'The recording goes on past 20 s: call again with start 20 for what follows.',
    ].join('\n'))
  })

  it('does not pass off a file cut short as silence to its stated end', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening()
    // It says ninety seconds and gives thirty-nine and a half: the rest of the file is not there.
    subprocess.handler = recording({ ffmpeg: sound(39.5) })
    const cut = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(text(cut)).toContain('What is said from 0 s to 90 s, each line at the second it starts:')
    expect(text(cut)).toContain('\nThe file gave no sound from 39.5 s to 90 s: its sound track has none there, or the file is cut short.\n</content>')
  })

  it('refuses a start at or past the stated end once nothing came out of the file from there', async () => {
    const path = await recordingFile()
    const { ctx, subprocess } = await listening()
    subprocess.handler = recording({ ffmpeg: sound(0) })
    const result = await readAudio(ctx, { file_path: 'talk.flac', start: 90 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(`cannot read "${path}" as audio: start (90 s) is at or past its end (90 s)`)
    // The file was listened to before it was believed, and the scratch file made for the call is removed all the same.
    expect(programsRun(subprocess)).toEqual(['ffprobe', 'ffmpeg'])
    expect(scratchCount()).toBe(1)
  })

  it('reads on from a start past the length a file states, when sound comes out of it there', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening()
    // A header that says three hundred seconds on a recording of nine hundred.
    subprocess.handler = recording({ ffprobe: { stdout: [audioProbe(300)] } }, 900)
    const first = await readAudio(ctx, { file_path: 'talk.flac' })
    expect(text(first)).toContain('flac audio, 44100 Hz, stereo, 300 s\nWhat is said from 0 s to 600 s')
    expect(text(first)).toContain('The recording may go on past 600 s: call again with start 600 for what follows.')
    // The start it was sent to is past the stated end, and is listened to all the same.
    const rest = await readAudio(ctx, { file_path: 'talk.flac', start: 600 })
    expect(rest.isError).toBe(false)
    expect(text(rest)).toContain('What is said from 600 s to 900 s')
    expect(text(rest)).not.toContain('call again')
  })
})

describe('argument validation runs before any process', () => {
  it.each([
    [{ file_path: '   ' }, 'file_path must be a non-empty string'],
    [{ file_path: 'notes.txt' }, 'read_audio only accepts MP3/WAV/FLAC/OGG/OGA/Opus/M4A/AAC and MP4/M4V/MOV/MKV/WebM/AVI paths'],
    [{ file_path: 'list.m3u8' }, 'read_audio only accepts'],
    [{ file_path: 'talk.flac', start: -1 }, 'start must be a number of seconds, zero or more'],
    [{ file_path: 'talk.flac', start: 5, end: 5 }, 'end must be a number of seconds, more than start'],
    [{ file_path: 'talk.flac', end: 0 }, 'end must be a number of seconds, more than start'],
    // Less than a millisecond apart is no stretch: written out for ffmpeg it would be zero, which it reads as no limit.
    [{ file_path: 'talk.flac', end: 0.0004 }, 'end must be a number of seconds, more than start'],
    [{ file_path: 'talk.flac', start: 5, end: 5.0003 }, 'end must be a number of seconds, more than start'],
    [{ file_path: 'talk.flac', start: '3' }, '"start"'],
  ])('refuses %j', async (args, message) => {
    await recordingFile()
    const { ctx, subprocess } = await listening()
    const result = await readAudio(ctx, args)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(message)
    expect(subprocess.spawns).toEqual([])
    expect(subprocess.lookups).toBe(0)
    expect(scratchCount()).toBe(0)
  })

  it('asks ffmpeg for the shortest stretch there is', async () => {
    await recordingFile()
    const { ctx, subprocess } = await listening()
    const result = await readAudio(ctx, { file_path: 'talk.flac', start: 5, end: 5.001 })
    expect(result.isError).toBe(false)
    // A stretch that passes for one at the millisecond and is shorter: `-t 0.000` would be no limit at all to ffmpeg.
    const shorter = await readAudio(ctx, { file_path: 'talk.flac', start: 0.0004, end: 0.0006 })
    expect(shorter.isError).toBe(false)
    expect(stretches(subprocess)).toEqual([['5.000', '0.001'], ['0.000', '0.001']])
  })

  it('reports a missing file and a directory through the fs vocabulary, and is no read for the edit policy', async () => {
    await recordingFile()
    await mkdir(join(workDir(), 'folder.mp3'))
    const { ctx, subprocess } = await listening()
    const observed: string[] = []
    ctx.on('fs/observed', (_target, observation) => void observed.push(observation.kind))
    const missing = await readAudio(ctx, { file_path: 'absent.mp3' })
    expect(missing.isError).toBe(true)
    expect(text(missing)).toContain('not found')
    expect(observed).toEqual(['absent'])

    const directory = await readAudio(ctx, { file_path: 'folder.mp3' })
    expect(directory.isError).toBe(true)
    expect(text(directory)).toContain('not a regular file')
    expect(subprocess.spawns).toEqual([])

    expect((await readAudio(ctx, { file_path: 'talk.flac' })).isError).toBe(false)
    expect(observed).toEqual(['absent'])
  })
})

describe('registration surface', () => {
  const names = (ctx: Context): string[] => ctx.tools.schemas().map(schema => schema.name).sort()

  it('is registered only for a deployment that set up speech recognition, and needs only a way to run programs', async () => {
    const unconfigured = await setup()
    expect(unconfigured.ctx.tools.get('read_audio')).toBeUndefined()

    const configured = await setup({ toolFs: SPEECH })
    expect(names(configured.ctx)).toEqual(['attach_file', 'edit', 'list_dir', 'read', 'read_audio', 'read_image', 'read_video', 'write'])

    const withoutAttachments = await setup({ attachments: false, toolFs: SPEECH })
    expect(names(withoutAttachments.ctx)).toEqual(['edit', 'list_dir', 'read', 'read_audio', 'write'])

    const withoutSubprocess = await setup({ subprocess: false, toolFs: SPEECH })
    expect(withoutSubprocess.ctx.tools.get('read_audio')).toBeUndefined()
  })

  it('withdraws read_audio when the subprocess service is disposed and restores it on remount', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime, { mode: 'native' })
    await ctx.plugin(LocalFileSystem, { cwd: workDir() })
    const subprocessFiber = await ctx.plugin(FakeSubprocess)
    await ctx.plugin(ToolFs, SPEECH)
    expect(names(ctx)).toContain('read_audio')

    await subprocessFiber.dispose()
    expect(names(ctx)).toEqual(['edit', 'list_dir', 'read', 'write'])

    await ctx.plugin(FakeSubprocess)
    expect(names(ctx)).toContain('read_audio')
  })

  it.each([
    [{ speechModel: SPEECH.speechModel }, 'tool-fs: speechModel and speechVadModel must be set together'],
    [{ speechVadModel: SPEECH.speechVadModel }, 'tool-fs: speechModel and speechVadModel must be set together'],
    [{ ...SPEECH, speechModel: '  ' }, 'tool-fs: speechModel must be a non-empty string'],
    [{ ...SPEECH, speechVadModel: '' }, 'tool-fs: speechVadModel must be a non-empty string'],
    [{ ...SPEECH, speechProgram: ' ' }, 'tool-fs: speechProgram must be a non-empty string'],
    // The recognizer runs in the workspace of the session: a relative path would be looked up there.
    [{ ...SPEECH, speechModel: 'models/parakeet' }, 'tool-fs: speechModel must be an absolute path'],
    [{ ...SPEECH, speechVadModel: './silero_vad.onnx' }, 'tool-fs: speechVadModel must be an absolute path'],
    [{ ...SPEECH, speechThreads: 0 }, 'tool-fs: speechThreads must be a positive integer'],
    [{ ...SPEECH, speechMaxSeconds: 1.5 }, 'tool-fs: speechMaxSeconds must be a positive integer'],
    [{ ...SPEECH, speechMaxSeconds: AUDIO_MAX_SECONDS + 1 }, `tool-fs: speechMaxSeconds must be at most ${AUDIO_MAX_SECONDS}`],
  ])('refuses the config %j when the plugin loads', async (config, message) => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime, { mode: 'native' })
    await ctx.plugin(LocalFileSystem, { cwd: workDir() })
    await expect(ctx.plugin(ToolFs, config)).rejects.toThrow(message)
  })

  // Only Windows has paths that start at the root of whichever drive the program happens to be on.
  it.runIf(process.platform === 'win32')('refuses a model path that names no drive', async () => {
    const ctx = new Context()
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime, { mode: 'native' })
    await ctx.plugin(LocalFileSystem, { cwd: workDir() })
    await expect(ctx.plugin(ToolFs, { ...SPEECH, speechModel: '/models/parakeet' })).rejects.toThrow('tool-fs: speechModel must be an absolute path')
    await expect(ctx.plugin(ToolFs, { ...SPEECH, speechVadModel: String.raw`\models\silero_vad.onnx` })).rejects.toThrow('tool-fs: speechVadModel must be an absolute path')
  })

  it('leaves the speech settings of a deployment without a model alone', async () => {
    // Without a model there is nothing to run, so nothing about running it is checked.
    const { ctx } = await setup({ toolFs: { speechThreads: 0, speechMaxSeconds: 99_999 } })
    expect(ctx.tools.get('read_audio')).toBeUndefined()
  })

  it('states its bound, takes turns, scales its time box with the bound, and presents a read-family card', async () => {
    const { ctx } = await listening()
    const tool = ctx.tools.get('read_audio')
    expect(tool?.description).toContain(`One call covers up to ${AUDIO_DEFAULT_MAX_SECONDS} seconds from start`)
    expect(AUDIO_DEFAULT_THREADS).toBe(4)
    // A transcription takes every thread it is given, so sibling calls take turns.
    expect(ctx.tools.executionMode({
      signal: testToolSignal, callId: CallId('audio-parallel'), name: 'read_audio', arguments: { file_path: 'a.mp3' },
    })).toEqual({ kind: 'exclusive' })
    expect(tool?.timeoutMs).toBe(SPEECH_MIN_TIMEOUT_MS)
    expect(tool?.presentCall?.({ file_path: 'demo.mp3' })).toEqual({
      card: 'generic',
      title: 'Read audio demo.mp3',
      kind: 'read',
      locations: [{ path: 'demo.mp3' }],
    })

    const hourly = await listening({ speechMaxSeconds: AUDIO_MAX_SECONDS })
    expect(hourly.ctx.tools.get('read_audio')?.timeoutMs).toBe(1_800_000)
    expect(hourly.ctx.tools.get('read_audio')?.description).toContain('One call covers up to 3600 seconds from start')
  })

  it('has read_video point at read_audio for the sound, only where read_audio exists', async () => {
    await clip()
    const withSound = JSON.parse(PROBE_JSON) as { streams: object[] }
    const probe = JSON.stringify({ ...withSound, streams: [...withSound.streams, { codec_type: 'audio', codec_name: 'aac' }] })
    const video = (spec: Parameters<typeof defaultRun>[0]) => (spec.argv.includes('json') ? { stdout: [probe] } : defaultRun(spec))

    const configured = await setup({ toolFs: SPEECH })
    configured.subprocess.handler = video
    expect(configured.ctx.tools.get('read_video')?.description).toContain('Audio is not included; read_audio transcribes it. Start with')
    expect(text(await readVideo(configured.ctx, { file_path: 'clip.mp4', frames: 1 }))).toContain(', 60 s, with an audio track (not included; read_audio transcribes it)\n')

    const unconfigured = await setup()
    unconfigured.subprocess.handler = video
    expect(unconfigured.ctx.tools.get('read_video')?.description).toContain('Audio is not included. Start with')
    expect(text(await readVideo(unconfigured.ctx, { file_path: 'clip.mp4', frames: 1 }))).toContain(', 60 s, with an audio track (not included)\n')
  })
})
