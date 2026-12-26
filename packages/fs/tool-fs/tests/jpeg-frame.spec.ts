/**
 * The frame header of a JPEG as `read_video` reads it before it puts
 * thumbnails on a sheet: what it says of a picture, which bytes it is not read
 * from, and when several pictures count as alike.
 */

import { describe, expect, it } from 'vitest'
import { readJpegFrame, unlikeFrames } from '../src/jpeg-frame.ts'
import { JPEG_16X16 } from './read-video-kit.ts'

/** The two bytes a JPEG starts with. */
const START = [0xFF, 0xD8]

/**
 * One segment: a marker, the length of what follows it, and that.
 * @param code - the second byte of the marker.
 * @param content - the bytes after the length.
 * @returns the bytes of the segment.
 */
function segment(code: number, content: readonly number[]): number[] {
  const length = content.length + 2
  return [0xFF, code, length >> 8, length & 0xFF, ...content]
}

/**
 * The content of a frame header.
 * @param width - the width of the picture.
 * @param height - its height.
 * @param sampling - the sampling byte of each component.
 * @param bits - the bits of a sample.
 * @returns the bytes after the length of the segment.
 */
function header(width: number, height: number, sampling: readonly number[], bits = 8): number[] {
  const components = sampling.flatMap((factors, id) => [id + 1, factors, 0])
  return [bits, height >> 8, height & 0xFF, width >> 8, width & 0xFF, sampling.length, ...components]
}

/** An application segment, as the one a JFIF file opens with. */
const APP0 = segment(0xE0, [0x4A, 0x46, 0x49, 0x46, 0])

/** A table of codes: its marker lies among those of the frame headers and is none. */
const TABLE = segment(0xC4, [0, 1, 2, 3])

/** Where the coded picture starts. */
const SCAN = segment(0xDA, [1, 1, 0, 0, 63, 0])

/**
 * A JPEG with one frame header.
 * @param code - the marker of the frame header: 0xC0 for a baseline picture, 0xC2 for a progressive one.
 * @param content - the content of the frame header.
 * @returns the bytes of the file, without a picture.
 */
function jpeg(code: number, content: readonly number[]): Uint8Array {
  return Uint8Array.from([...START, ...APP0, ...TABLE, ...segment(code, content), ...SCAN, 0xFF, 0xD9])
}

const COLOUR_420 = [0x22, 0x11, 0x11]
const COLOUR_444 = [0x11, 0x11, 0x11]

describe('the frame header of a JPEG', () => {
  it('says the size, the bits and the sampling of what ffmpeg encodes', () => {
    expect(readJpegFrame(JPEG_16X16)).toEqual({ width: 16, height: 16, bits: 8, sampling: ['2x2', '1x1', '1x1'] })
  })

  it('is read past the segments ahead of it, the table whose marker lies among the frame headers included', () => {
    expect(readJpegFrame(jpeg(0xC0, header(320, 200, COLOUR_444)))).toEqual({ width: 320, height: 200, bits: 8, sampling: ['1x1', '1x1', '1x1'] })
    expect(readJpegFrame(jpeg(0xC0, header(65500, 4, [0x11])))).toEqual({ width: 65500, height: 4, bits: 8, sampling: ['1x1'] })
  })

  it('is read from a progressive picture as from a baseline one', () => {
    expect(readJpegFrame(jpeg(0xC2, header(320, 200, COLOUR_420, 12)))).toEqual({ width: 320, height: 200, bits: 12, sampling: ['2x2', '1x1', '1x1'] })
  })

  it('is read in a view of a larger buffer, from where the view starts', () => {
    const file = jpeg(0xC0, header(48, 44, COLOUR_420))
    const held = Uint8Array.from([1, 2, 3, ...file, 4, 5])
    expect(readJpegFrame(held.subarray(3, 3 + file.length))).toEqual({ width: 48, height: 44, bits: 8, sampling: ['2x2', '1x1', '1x1'] })
  })

  it('is found after fill bytes and after a marker that stands alone', () => {
    const filled = Uint8Array.from([...START, 0xFF, 0xFF, ...segment(0xC0, header(8, 8, [0x11]))])
    expect(readJpegFrame(filled)).toEqual({ width: 8, height: 8, bits: 8, sampling: ['1x1'] })
    for (const alone of [0x01, 0xD0, 0xD7]) {
      const marked = Uint8Array.from([...START, 0xFF, alone, ...segment(0xC0, header(8, 8, [0x11]))])
      expect(readJpegFrame(marked)).toEqual({ width: 8, height: 8, bits: 8, sampling: ['1x1'] })
    }
  })

  it('is not read from bytes that are no JPEG', () => {
    expect(readJpegFrame(new Uint8Array())).toBeUndefined()
    expect(readJpegFrame(Uint8Array.from([0xFF]))).toBeUndefined()
    expect(readJpegFrame(Uint8Array.from([0x89, 0x50, 0x4E, 0x47, 0, 0, 0, 0]))).toBeUndefined()
    expect(readJpegFrame(Uint8Array.from([0xFF, 0xD9, ...segment(0xC0, header(8, 8, [0x11]))]))).toBeUndefined()
    // After the start, something that is no marker.
    expect(readJpegFrame(Uint8Array.from([...START, 0x00, 0xC0, 0, 11, ...header(8, 8, [0x11])]))).toBeUndefined()
  })

  it('is not read from a JPEG cut short of it, or within it', () => {
    const whole = jpeg(0xC0, header(320, 200, COLOUR_420))
    const frameAt = START.length + APP0.length + TABLE.length
    // Nothing after the start, the start of a segment, and a frame header missing its last byte.
    for (const length of [START.length, START.length + 3, frameAt + 4, frameAt + 4 + 14]) {
      expect(readJpegFrame(whole.subarray(0, length))).toBeUndefined()
    }
    expect(readJpegFrame(whole.subarray(0, frameAt + 4 + 15))).toEqual({ width: 320, height: 200, bits: 8, sampling: ['2x2', '1x1', '1x1'] })
  })

  it('is not read from a frame header shorter than it says, or than the components it counts', () => {
    // A segment of four bytes where six come ahead of the components.
    expect(readJpegFrame(Uint8Array.from([...START, ...segment(0xC0, [8, 0, 200, 1])]))).toBeUndefined()
    // Three components counted, two there.
    const short = header(320, 200, COLOUR_420).slice(0, -3)
    expect(readJpegFrame(Uint8Array.from([...START, ...segment(0xC0, short)]))).toBeUndefined()
    // A length that does not count its own two bytes.
    expect(readJpegFrame(Uint8Array.from([...START, 0xFF, 0xE0, 0, 1, 0, 0]))).toBeUndefined()
  })

  it('is not read from a JPEG whose picture starts, or which ends, without one', () => {
    expect(readJpegFrame(Uint8Array.from([...START, ...APP0, ...SCAN, ...segment(0xC0, header(8, 8, [0x11]))]))).toBeUndefined()
    expect(readJpegFrame(Uint8Array.from([...START, ...APP0, 0xFF, 0xD9, 0, 0]))).toBeUndefined()
    expect(readJpegFrame(Uint8Array.from([...START, ...APP0, ...TABLE]))).toBeUndefined()
  })
})

describe('pictures that count as alike', () => {
  const one = jpeg(0xC0, header(320, 200, COLOUR_420))

  it('are those whose frame headers say the same, one picture alone included', () => {
    expect(unlikeFrames([one])).toBeUndefined()
    expect(unlikeFrames([one, jpeg(0xC0, header(320, 200, COLOUR_420)), one])).toBeUndefined()
    // How the picture is coded is not what a sheet is laid out by.
    expect(unlikeFrames([one, jpeg(0xC2, header(320, 200, COLOUR_420))])).toBeUndefined()
  })

  it.each([
    ['its colour sampled another way', jpeg(0xC0, header(320, 200, COLOUR_444)), '320x200 px, sampled 1x1 1x1 1x1'],
    ['another width', jpeg(0xC0, header(324, 200, COLOUR_420)), '324x200 px, sampled 2x2 1x1 1x1'],
    ['another height', jpeg(0xC0, header(320, 204, COLOUR_420)), '320x204 px, sampled 2x2 1x1 1x1'],
    ['no colour', jpeg(0xC0, header(320, 200, [0x11])), '320x200 px, sampled 1x1'],
    ['more bits a sample', jpeg(0xC0, header(320, 200, COLOUR_420, 12)), '320x200 px, 12 bits a sample, sampled 2x2 1x1 1x1'],
  ])('are not a picture and one with %s', (_difference, other, told) => {
    expect(unlikeFrames([one, one, other, other, one])).toBe(`320x200 px, sampled 2x2 1x1 1x1; ${told}`)
  })

  it('are not pictures one of which has no frame header that can be read, nor one such picture alone', () => {
    const cut = one.subarray(0, 12)
    expect(unlikeFrames([one, cut])).toBe('320x200 px, sampled 2x2 1x1 1x1; a JPEG without a frame header that can be read')
    expect(unlikeFrames([cut])).toBe('a JPEG without a frame header that can be read')
    expect(unlikeFrames([cut, cut])).toBe('a JPEG without a frame header that can be read')
  })
})
