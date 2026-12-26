/**
 * The pure part of `read_video`: the instants a read samples, which frame is
 * on screen at each, ffprobe's timestamp listing, and the facts its probe states.
 */

import { describe, expect, it } from 'vitest'
import {
  createFrameIndex, createLineReader, createTimestampReader, formatSeconds, frameSpan, frameTimes, parseVideoProbe, secondsText, spanText,
} from '../src/video-frames.ts'
import { PROBE_JSON, STREAM } from './read-video-kit.ts'

describe('secondsText', () => {
  it('writes seconds to the millisecond, without trailing zeros, and formatSeconds adds the unit', () => {
    expect(secondsText(12.3456)).toBe('12.346')
    expect(secondsText(60)).toBe('60')
    expect(secondsText(0.0004)).toBe('0')
    expect(formatSeconds(12.3456)).toBe('12.346 s')
    expect(formatSeconds(60)).toBe('60 s')
  })
})

describe('frameSpan and spanText', () => {
  it('tell when a frame was on screen without the timestamp it is decoded by', () => {
    expect(frameSpan({ atSeconds: 31.25, frameSeconds: 31.2 })).toEqual({ atSeconds: 31.25 })
    expect(frameSpan({ atSeconds: 31.25, untilSeconds: 53.75, frameSeconds: 30 })).toEqual({ atSeconds: 31.25, untilSeconds: 53.75 })
  })

  it('write one instant as its second, and several in a row as the span the picture held', () => {
    expect(spanText({ atSeconds: 31.25 })).toBe('31.25 s')
    expect(spanText({ atSeconds: 31.25, untilSeconds: 53.75 })).toBe('31.25 s to 53.75 s (unchanged)')
  })
})

describe('frameTimes', () => {
  it('samples the midpoints of equal slices of the range', () => {
    expect(frameTimes(0, 60, 4)).toEqual([7.5, 22.5, 37.5, 52.5])
    expect(frameTimes(10, 20, 5)).toEqual([11, 13, 15, 17, 19])
    expect(frameTimes(0, 10, 1)).toEqual([5])
  })

  it('yields the single instant of a range with no length', () => {
    expect(frameTimes(12.5, 12.5, 8)).toEqual([12.5])
  })

  it('drops instants that round to the same millisecond', () => {
    expect(frameTimes(0, 0.002, 8)).toEqual([0, 0.001, 0.002])
  })
})

describe('createFrameIndex', () => {
  const index = (instants: number[], frames: number[]) => {
    const built = createFrameIndex(instants)
    for (const frame of frames) built.add(frame)
    return built.samples()
  }

  it('picks the last frame at or before each instant, whatever order the frames arrive in', () => {
    expect(index([1, 2.5, 4], [0, 2, 1, 3, 5])).toEqual([
      { atSeconds: 1, frameSeconds: 1 },
      { atSeconds: 2.5, frameSeconds: 2 },
      { atSeconds: 4, frameSeconds: 3 },
    ])
  })

  it('returns a frame held across several instants once, with the span it was on screen', () => {
    expect(index([1, 3, 5, 7, 9], [0, 2, 8])).toEqual([
      { atSeconds: 1, frameSeconds: 0 },
      { atSeconds: 3, untilSeconds: 7, frameSeconds: 2 },
      { atSeconds: 9, frameSeconds: 8 },
    ])
    // Past the last frame the picture stays: nothing replaces it.
    expect(index([10, 20, 30], [4])).toEqual([{ atSeconds: 10, untilSeconds: 30, frameSeconds: 4 }])
  })

  it('shows the first frame at an instant ahead of it', () => {
    expect(index([0.05, 1], [0.9, 0.128])).toEqual([
      { atSeconds: 0.05, frameSeconds: 0.128 },
      { atSeconds: 1, frameSeconds: 0.9 },
    ])
    expect(index([0.01, 0.02], [0.5])).toEqual([{ atSeconds: 0.01, untilSeconds: 0.02, frameSeconds: 0.5 }])
  })

  it('has no samples for a video without frames', () => {
    expect(index([1, 2], [])).toEqual([])
  })
})

describe('createLineReader', () => {
  const read = (maxChars: number, chunks: string[]) => {
    const lines: string[] = []
    const reader = createLineReader(maxChars, line => void lines.push(line))
    for (const chunk of chunks) reader.push(Buffer.from(chunk))
    reader.end()
    return lines
  }

  it('hands over each line once it is whole, and the unfinished one at the end', () => {
    expect(read(8, ['one\ntw', 'o\n\nthr', 'ee'])).toEqual(['one', 'two', '', 'three'])
    expect(read(8, [])).toEqual([''])
  })

  it('skips a line longer than its bound, however many chunks it came in', () => {
    expect(read(4, ['12345\nabcd\n', 'x'.repeat(50), 'x'.repeat(50), '\nlast'])).toEqual(['abcd', 'last'])
  })
})

describe('createTimestampReader', () => {
  const read = (startSeconds: number, chunks: string[]) => {
    const frames: number[] = []
    const reader = createTimestampReader(startSeconds, at => void frames.push(at))
    for (const chunk of chunks) reader.push(Buffer.from(chunk))
    reader.end()
    return frames
  }

  it('reads lines split across chunks and counts from the start of the container', () => {
    expect(read(100, ['100.000000,99.9', '60000\n100.040000,100.000000\r\n100.12', '0000,100.080000'])).toEqual([0, 0.04, 0.12])
  })

  it('counts a frame without a presentation time by its decode time and skips lines with neither', () => {
    expect(read(0, ['N/A,0.080000\nN/A,N/A\n\nside_data\n0.200000\n'])).toEqual([0.08, 0.2])
  })

  it('skips a line too long to be a timestamp instead of keeping it', () => {
    // No line break for 200 characters, then real output: the run of digits is not read as a time.
    expect(read(0, ['7'.repeat(100), '7'.repeat(100), '\n1.500000,1.500000\n', '8'.repeat(65), '\n2.5,2.5'])).toEqual([1.5, 2.5])
    expect(read(0, ['9'.repeat(64) + '\n'])).toEqual([1e64])
  })

  it('reads a view into a larger buffer, as a pooled stream chunk is', () => {
    const frames: number[] = []
    const reader = createTimestampReader(0, at => void frames.push(at))
    reader.push(Buffer.from('xx1.500000,1.500000\nyy').subarray(2, 22))
    reader.end()
    expect(frames).toEqual([1.5])
  })
})

describe('parseVideoProbe', () => {
  const probe = (value: unknown) => parseVideoProbe(JSON.stringify(value), 'clip.mp4')

  it('reads the first video stream, the container duration and the audio presence', () => {
    expect(parseVideoProbe(PROBE_JSON, 'clip.mp4')).toEqual({ stream: STREAM, statedSeconds: 60, startSeconds: 0 })
    expect(probe({
      streams: [
        { codec_type: 'audio', codec_name: 'aac' },
        { codec_type: 'video', codec_name: 'vp9', width: 1920, height: 1080, avg_frame_rate: '30000/1001' },
      ],
      format: { duration: '12.5', start_time: '100.021000' },
    })).toEqual({
      stream: { width: 1920, height: 1080, frameRate: 29.97, codec: 'vp9', hasAudio: true },
      statedSeconds: 12.5,
      startSeconds: 100.021,
    })
  })

  it('counts from zero when the container names no usable start', () => {
    const started = (start_time: unknown) => probe({ streams: [{ codec_type: 'video', width: 320, height: 240 }], format: { duration: '3', start_time } })
    expect(started('N/A').startSeconds).toBe(0)
    expect(started(7).startSeconds).toBe(0)
    expect(started(undefined).startSeconds).toBe(0)
    expect(started('-0.5').startSeconds).toBe(-0.5)
  })

  it('reads past entries that are not objects', () => {
    expect(probe({
      streams: [null, 3, 'video', { codec_type: 'video', width: 320, height: 240, side_data_list: [null, { rotation: 90 }] }],
      format: { duration: '3' },
    }).stream).toMatchObject({ width: 240, height: 320 })
  })

  it('falls back to the stream duration, an unknown codec and no frame rate', () => {
    expect(probe({ streams: [{ codec_type: 'video', width: 320, height: 240, avg_frame_rate: '0/0', duration: 3 }], format: 'n/a' }))
      .toEqual({ stream: { width: 320, height: 240, codec: 'unknown', hasAudio: false }, statedSeconds: 3, startSeconds: 0 })
    expect(probe({ streams: [{ codec_type: 'video', width: 320, height: 240, avg_frame_rate: '24', duration: '3' }], format: {} }).stream.frameRate).toBe(24)
    expect(probe({ streams: [{ codec_type: 'video', width: 320, height: 240, avg_frame_rate: 24, duration: '3' }] }).stream.frameRate).toBeUndefined()
  })

  it('states no frame rate when the one named rounds to nothing', () => {
    const rated = (avg_frame_rate: string) => probe({ streams: [{ codec_type: 'video', width: 320, height: 240, avg_frame_rate }], format: { duration: '3' } }).stream.frameRate
    // One frame every five minutes would otherwise read as 0 fps, and its frame interval as endless.
    expect(rated('1/300')).toBeUndefined()
    expect(rated('1/100')).toBe(0.01)
    expect(rated('-25/1')).toBeUndefined()
    expect(rated('25/0')).toBeUndefined()
  })

  it('reports the size in square pixels of a picture whose pixels are not square, and nothing more for one whose are', () => {
    const shaped = (shape: unknown, rotation?: number, width = 1440) => probe({
      streams: [{
        codec_type: 'video', width, height: 1080, sample_aspect_ratio: shape,
        ...rotation === undefined ? {} : { side_data_list: [{ rotation }] },
      }],
      format: { duration: '4' },
    })
    // Pixels 4 wide to 3 tall: the picture is shown 1920 wide. The stream keeps the size it is stored at.
    expect(shaped('4:3')).toMatchObject({ stream: { width: 1440, height: 1080 }, displaySize: { width: 1920, height: 1080 } })
    // Narrow pixels, to the nearest pixel.
    expect(shaped('10:11').displaySize).toEqual({ width: 1309, height: 1080 })
    // Turned a quarter, the side that pixels widen is the height.
    expect(shaped('4:3', 90)).toMatchObject({ stream: { width: 1080, height: 1440 }, displaySize: { width: 1080, height: 1920 } })
    // Ten to one either way is the most a shape is followed, and a picture so narrow that nothing would be
    // left of it still gives one pixel.
    expect(shaped('10:1').displaySize).toEqual({ width: 14_400, height: 1080 })
    expect(shaped('1:10').displaySize).toEqual({ width: 144, height: 1080 })
    expect(shaped('1:10', undefined, 4).displaySize).toEqual({ width: 1, height: 1080 })
    // Square pixels, a shape the file does not state, anything that is no shape, and a shape no video is made with.
    const shapeless = ['1:1', '16:16', '0:1', '4:0', '-4:3', 'N/A', '4', '', 'a:b', '1e400:1', '100000:1', '1:100000', '11:1', '1:11', 4 / 3, null, undefined]
    for (const none of shapeless) {
      expect(shaped(none)).not.toHaveProperty('displaySize')
    }
  })

  it('reports the displayed size of a video stored a quarter turn away', () => {
    const turned = (rotation: unknown) => probe({
      streams: [{ codec_type: 'video', width: 1920, height: 1080, side_data_list: [{ side_data_type: 'other' }, { rotation }] }],
      format: { duration: '4' },
    }).stream
    expect(turned(-90)).toMatchObject({ width: 1080, height: 1920 })
    expect(turned(270)).toMatchObject({ width: 1080, height: 1920 })
    expect(turned(180)).toMatchObject({ width: 1920, height: 1080 })
    expect(turned('90')).toMatchObject({ width: 1920, height: 1080 })
  })

  it('refuses output that names no usable video stream', () => {
    expect(() => parseVideoProbe('not json', 'clip.mp4')).toThrow('cannot read "clip.mp4" as a video: it has no video stream')
    expect(() => parseVideoProbe('3', 'clip.mp4')).toThrow('it has no video stream')
    expect(() => parseVideoProbe('null', 'clip.mp4')).toThrow('it has no video stream')
    expect(() => probe({ streams: 'none' })).toThrow('it has no video stream')
    expect(() => probe({ streams: [{ codec_type: 'audio' }] })).toThrow('it has no video stream')
    expect(() => probe({ streams: [{ codec_type: 'video', width: 0, height: 360 }] })).toThrow('it has no video stream')
    expect(() => probe({ streams: [{ codec_type: 'video', width: 640, height: 'tall' }] })).toThrow('it has no video stream')
    expect(() => probe({ streams: [{ codec_type: 'video', width: 640, height: {} }] })).toThrow('it has no video stream')
  })

  it('states no duration when neither the container nor the stream states a usable one', () => {
    const unstated = probe({ streams: [{ codec_type: 'video', width: 640, height: 360, duration: 'N/A' }], format: { duration: '-1' } })
    expect(unstated).toEqual({ stream: { width: 640, height: 360, codec: 'unknown', hasAudio: false }, startSeconds: 0 })
  })
})
