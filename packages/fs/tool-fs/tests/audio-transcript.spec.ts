/**
 * The pure helpers of `read_audio`: what a probe states about the sound of a
 * file, the transcript the recognizer prints, and the stretch of a recording
 * one call accounts for. All of it is worked out from what programs said about
 * an untrusted file.
 */

import { describe, expect, it } from 'vitest'
import { coveredStretch, parseAudioProbe, parseTranscript, resumePoint, roundSeconds, withinStretch } from '../src/audio-transcript.ts'
import type { Listening } from '../src/audio-transcript.ts'

describe('parseAudioProbe', () => {
  it('reads the first audio stream, the stated duration and where the clock starts', () => {
    const json = JSON.stringify({
      streams: [
        { codec_type: 'video', codec_name: 'h264', duration: '61.000000' },
        { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, duration: '59.500000' },
        { codec_type: 'audio', codec_name: 'opus', sample_rate: '16000', channels: 1 },
      ],
      format: { start_time: '1.400000', duration: '61.000000' },
    })
    expect(parseAudioProbe(json, 'clip.mp4')).toEqual({
      stream: { codec: 'aac', sampleRate: 48000, channels: 2 },
      statedSeconds: 61,
      startSeconds: 1.4,
    })
  })

  it('falls back to the duration of the stream when the container states none', () => {
    const json = JSON.stringify({ streams: [{ codec_type: 'audio', codec_name: 'flac', duration: '12.5' }], format: { duration: 'N/A' } })
    expect(parseAudioProbe(json, 'a.flac')).toEqual({ stream: { codec: 'flac' }, statedSeconds: 12.5, startSeconds: 0 })
    // A raw stream states neither.
    expect(parseAudioProbe(JSON.stringify({ streams: [{ codec_type: 'audio', codec_name: 'aac', channels: 1 }] }), 'a.aac'))
      .toEqual({ stream: { codec: 'aac', channels: 1 }, startSeconds: 0 })
  })

  it('keeps only what the file states soundly', () => {
    const json = JSON.stringify({
      streams: [null, 'audio', { codec_type: 'audio', codec_name: 7, sample_rate: '0', channels: -2, duration: 'soon' }],
      format: { start_time: 'N/A', duration: -3 },
    })
    expect(parseAudioProbe(json, 'a.ogg')).toEqual({ stream: { codec: 'unknown' }, startSeconds: 0 })
  })

  it.each([
    ['not json at all'],
    ['null'],
    ['[]'],
    [JSON.stringify({ streams: 'none' })],
    [JSON.stringify({ streams: [{ codec_type: 'video', codec_name: 'h264' }], format: [] })],
  ])('refuses a file without an audio track: %s', (json) => {
    expect(() => parseAudioProbe(json, '/w/silent.mp4')).toThrow('cannot read "/w/silent.mp4" as audio: it has no audio track')
  })
})

describe('parseTranscript', () => {
  it('reads each stretch of speech onto the clock of the recording', () => {
    const output = [
      '0.250 -- 4.500: Buenos días a todos.',
      '5 -- 9.75:   Empezamos con el informe.  ',
      '12.100 -- 13.000: ',
    ].join('\r\n')
    expect(parseTranscript(output, 600.1)).toEqual([
      { startSeconds: 600.35, endSeconds: 604.6, text: 'Buenos días a todos.' },
      { startSeconds: 605.1, endSeconds: 609.85, text: 'Empezamos con el informe.' },
    ])
  })

  it('skips what is not a stretch of speech, and a line too long to be one', () => {
    const output = [
      'Creating recognizer ...',
      '1.5 - 2.5: one dash is not the separator',
      `3.000 -- 4.000: ${'a'.repeat(4000)}`,
      '-1.000 -- 2.000: a negative time is not a time',
      '6.000 -- 7.000: kept',
    ].join('\n')
    expect(parseTranscript(output, 0)).toEqual([{ startSeconds: 6, endSeconds: 7, text: 'kept' }])
  })

  it('takes out the characters that could redraw or reorder the text around what was said', () => {
    const output = '1.000 -- 2.000: left\u001B[2Jright\u202Eflipped\u2028next\u0007\n3.000 -- 4.000: \u200B\u200B\n'
    expect(parseTranscript(output, 0)).toEqual([{ startSeconds: 1, endSeconds: 2, text: 'left [2Jright flipped next' }])
  })
})

describe('withinStretch', () => {
  it('ends no line after the stretch, and drops a line that starts where nothing was recorded', () => {
    const lines = [
      { startSeconds: 2, endSeconds: 9, text: 'whole' },
      { startSeconds: 584, endSeconds: 601.3, text: 'closed by the silence after the stretch' },
      { startSeconds: 600, endSeconds: 601.9, text: 'heard in that silence' },
    ]
    expect(withinStretch(lines, 600)).toEqual([
      { startSeconds: 2, endSeconds: 9, text: 'whole' },
      { startSeconds: 584, endSeconds: 600, text: 'closed by the silence after the stretch' },
    ])
    expect(withinStretch([], 600)).toEqual([])
  })
})

describe('resumePoint', () => {
  const line = (startSeconds: number, endSeconds: number) => ({ startSeconds, endSeconds, text: 'said' })

  it('is the end of the stretch when nothing was being said there', () => {
    expect(resumePoint([], 0, 600)).toBe(600)
    expect(resumePoint([line(2, 9), line(580, 599.4)], 0, 600)).toBe(600)
  })

  it('is the start of the sentence still being said where the stretch stops', () => {
    expect(resumePoint([line(2, 9), line(583.878, 600)], 0, 600)).toBe(583.878)
    expect(resumePoint([line(1190, 1199.5)], 600, 1200)).toBe(1190)
  })

  it('stays at the end when going back would give up more than half of the stretch', () => {
    expect(resumePoint([line(602, 630)], 600, 630)).toBe(630)
    expect(resumePoint([line(615, 630)], 600, 630)).toBe(615)
  })
})

describe('coveredStretch', () => {
  /** A call from the start of a recording, to its end, ten minutes at a time. */
  const listening = (given: Partial<Listening>): Listening => ({
    startSeconds: 0, askedSeconds: Number.POSITIVE_INFINITY, maxSeconds: 600, heardSeconds: 600, statedSeconds: undefined, ...given,
  })

  it('ends where the sound ran out, and says nothing follows', () => {
    expect(coveredStretch(listening({ heardSeconds: 90, statedSeconds: 90 }))).toEqual({ endSeconds: 90, goesOn: false })
    expect(coveredStretch(listening({ heardSeconds: 42.5 }))).toEqual({ endSeconds: 42.5, goesOn: false })
    expect(coveredStretch(listening({ startSeconds: 1200, heardSeconds: 300, statedSeconds: 1500 })))
      .toEqual({ endSeconds: 1500, goesOn: false })
  })

  it('stops at the bound and says more follows, with or without a stated length', () => {
    expect(coveredStretch(listening({ statedSeconds: 1500 }))).toEqual({ endSeconds: 600, goesOn: true })
    expect(coveredStretch(listening({}))).toEqual({ endSeconds: 600, goesOn: true })
    expect(coveredStretch(listening({ startSeconds: 100, askedSeconds: 700, statedSeconds: 1500 })))
      .toEqual({ endSeconds: 700, goesOn: true })
  })

  it('takes sound a hair short of the bound, or past it, for the bound', () => {
    // A decoder leaves a few samples out, or puts a few in.
    expect(coveredStretch(listening({ heardSeconds: 599.96 }))).toEqual({ endSeconds: 599.96, goesOn: true })
    expect(coveredStretch(listening({ heardSeconds: 599.94 }))).toEqual({ endSeconds: 599.94, goesOn: false })
    expect(coveredStretch(listening({ heardSeconds: 600.02, statedSeconds: 1500 }))).toEqual({ endSeconds: 600, goesOn: true })
  })

  it('covers a range the caller bounded to its end, and no further', () => {
    expect(coveredStretch(listening({ startSeconds: 10.5, askedSeconds: 9.5, heardSeconds: 9.5, statedSeconds: 1500 })))
      .toEqual({ endSeconds: 20, goesOn: false })
    // Asked for the bound itself, or a hair more: nothing was left out.
    expect(coveredStretch(listening({ askedSeconds: 600, statedSeconds: 1500 }))).toEqual({ endSeconds: 600, goesOn: false })
    expect(coveredStretch(listening({ askedSeconds: 600.04, statedSeconds: 1500 }))).toEqual({ endSeconds: 600, goesOn: false })
    expect(coveredStretch(listening({ askedSeconds: 600.06, statedSeconds: 1500 }))).toEqual({ endSeconds: 600, goesOn: true })
  })

  it('does not send the caller on when the file says the recording ends right at the bound', () => {
    expect(coveredStretch(listening({ statedSeconds: 600 }))).toEqual({ endSeconds: 600, goesOn: false })
    expect(coveredStretch(listening({ statedSeconds: 600.04 }))).toEqual({ endSeconds: 600, goesOn: false })
    expect(coveredStretch(listening({ startSeconds: 600, statedSeconds: 1200 }))).toEqual({ endSeconds: 1200, goesOn: false })
  })

  it('believes the sound over a stated length it outran', () => {
    // The file says five minutes and ten came out of it: there may be more.
    expect(coveredStretch(listening({ statedSeconds: 300 }))).toEqual({ endSeconds: 600, goesOn: true })
    expect(coveredStretch(listening({ heardSeconds: 450, statedSeconds: 300 }))).toEqual({ endSeconds: 450, goesOn: false })
  })

  it('counts the time a track holds no sound where the file says the recording runs on, and says from where', () => {
    // Nothing came out of the first twenty seconds of a minute-long video: its sound starts later.
    expect(coveredStretch(listening({ askedSeconds: 20, heardSeconds: 0, statedSeconds: 60 })))
      .toEqual({ endSeconds: 20, goesOn: false, noSoundFromSeconds: 0 })
    // The sound stopped at ten seconds and the recording runs to forty: the call covered its twenty and more follows.
    expect(coveredStretch(listening({ maxSeconds: 20, heardSeconds: 10, statedSeconds: 40 })))
      .toEqual({ endSeconds: 20, goesOn: true, noSoundFromSeconds: 10 })
    // The sound stops before the pictures do, or the file is cut short: the same to the one listening.
    expect(coveredStretch(listening({ startSeconds: 30, heardSeconds: 9.5, statedSeconds: 100 })))
      .toEqual({ endSeconds: 100, goesOn: false, noSoundFromSeconds: 39.5 })
  })

  it('does not tell of less than a second without sound', () => {
    // The pictures of a video outlast its sound by a frame or two.
    expect(coveredStretch(listening({ heardSeconds: 59.02, statedSeconds: 60 }))).toEqual({ endSeconds: 60, goesOn: false })
    expect(coveredStretch(listening({ heardSeconds: 59, statedSeconds: 60 })))
      .toEqual({ endSeconds: 60, goesOn: false, noSoundFromSeconds: 59 })
    // Sound that outran the stated length is not missing.
    expect(coveredStretch(listening({ heardSeconds: 61, statedSeconds: 60 }))).toEqual({ endSeconds: 61, goesOn: false })
  })

  it('finds no stretch where no sound came out and nothing says the recording runs on', () => {
    expect(coveredStretch(listening({ startSeconds: 642.5, heardSeconds: 0 }))).toBeUndefined()
    expect(coveredStretch(listening({ startSeconds: 90, heardSeconds: 0, statedSeconds: 90 }))).toBeUndefined()
  })

  it('rounds the end to the millisecond', () => {
    expect(coveredStretch(listening({ startSeconds: 0.1, askedSeconds: 0.2, heardSeconds: 0.2 })))
      .toEqual({ endSeconds: 0.3, goesOn: false })
  })
})

describe('roundSeconds', () => {
  it('rounds to the millisecond', () => {
    expect(roundSeconds(0.1 + 0.2)).toBe(0.3)
    expect(roundSeconds(12.34567)).toBe(12.346)
  })
})
