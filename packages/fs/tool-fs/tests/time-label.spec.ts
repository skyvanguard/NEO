/**
 * The time `read_video` writes above a frame: the ffmpeg filters that add the
 * band and draw the digits, the room they take, how wide a frame can be for
 * the picture and the band to fit an image, and the one size several frames
 * are cut to. `read-video.e2e.ts` runs the filters through the host's ffmpeg.
 */

import { describe, expect, it } from 'vitest'
import { fitLabelledWidth, isWithin, labelledSize, timeLabel, uniformCut } from '../src/time-label.ts'

/** The `drawbox` filters of a label, as their `x:y:w:h`. */
function boxes(filters: string): string[] {
  return filters.split(',drawbox=').slice(1).map((box) => {
    const [x, y, w, h, color, thickness] = box.split(':')
    expect([color, thickness]).toEqual(['color=white', 't=fill'])
    return [x, y, w, h].map(field => (field as string).split('=')[1]).join(':')
  })
}

describe('timeLabel', () => {
  it('adds a band above the picture and draws each run of lit cells as one white box', () => {
    const label = timeLabel('1', 600)
    // Cells of two pixels: the band is nine of them, rounded up to the grid, and the text starts two cells in and one down.
    expect(label.bandHeight).toBe(20)
    expect(label.minWidth).toBe(20)
    expect(label.filters.split(',drawbox=')[0]).toBe('pad=w=\'4*ceil(max(iw,20)/4)\':h=\'4*ceil((ih+20)/4)\':x=0:y=20:color=black')
    expect(boxes(label.filters)).toEqual([
      '8:2:2:2',
      '6:4:4:2',
      '8:6:2:2',
      '8:8:2:2',
      '8:10:2:2',
      '8:12:2:2',
      '6:14:6:2',
    ])
  })

  it('draws a row with two runs as two boxes, and leaves one cell between glyphs', () => {
    // The zero: its second row lights the first and the last of five cells.
    expect(boxes(timeLabel('0', 600).filters).slice(0, 3)).toEqual(['6:2:6:2', '4:4:2:2', '12:4:2:2'])
    // A second digit starts six cells after the first.
    expect(boxes(timeLabel('11', 600).filters)[7]).toBe('20:2:2:2')
  })

  it('gives the decimal point one cell on the lowest row', () => {
    const drawn = boxes(timeLabel('1.5', 600).filters)
    expect(drawn).toHaveLength(7 + 1 + 8)
    expect(drawn[7]).toBe('16:14:2:2')
    // The five starts two cells after the point.
    expect(drawn[8]).toBe('20:2:10:2')
  })

  it('draws every digit', () => {
    const drawn = boxes(timeLabel('0123456789', 600).filters)
    expect(drawn).toHaveLength(13 + 7 + 8 + 7 + 9 + 8 + 9 + 7 + 11 + 9)
    // Ten digits of six cells each after the two at the left, and one more at the right.
    expect(timeLabel('0123456789', 600).minWidth).toBe(128)
  })

  it('sizes the cell by the width of the picture, never under two pixels', () => {
    expect(timeLabel('7', 160).bandHeight).toBe(20)
    expect(timeLabel('7', 749).bandHeight).toBe(20)
    expect(timeLabel('7', 896).bandHeight).toBe(28)
    expect(timeLabel('7', 1280).bandHeight).toBe(36)
    expect(timeLabel('7', 1920).bandHeight).toBe(56)
    // Three-pixel cells at 896 wide: the top bar of the seven is fifteen pixels long.
    expect(boxes(timeLabel('7', 896).filters)[0]).toBe('6:3:15:3')
    expect(timeLabel('7', 896).filters).toContain('pad=w=\'4*ceil(max(iw,28)/4)\':h=\'4*ceil((ih+28)/4)\':x=0:y=28:color=black')
  })

  it('makes the image wide enough for the whole text when the picture is narrower', () => {
    // Seven digits and a point at two pixels a cell: 2 + 7 * 6 + 2 + 1 cells.
    expect(timeLabel('3599.999', 96).minWidth).toBe(96)
    expect(timeLabel('86399.999', 96).minWidth).toBe(108)
  })

  it('gives no room to a character it has no glyph for', () => {
    expect(timeLabel('1 s', 600)).toEqual(timeLabel('1', 600))
    expect(boxes(timeLabel('', 600).filters)).toEqual([])
  })
})

describe('a frame cut to a size it shares with others', () => {
  it('is put on a canvas of exactly that size, with the band and the digits where they always are', () => {
    const free = timeLabel('1', 600)
    const fixed = timeLabel('1', 600, { width: 640, height: 400 })
    expect(fixed.filters.split(',drawbox=')[0]).toBe('pad=w=640:h=400:x=0:y=20:color=black')
    expect(fixed.filters.split(',drawbox=').slice(1)).toEqual(free.filters.split(',drawbox=').slice(1))
    expect([fixed.bandHeight, fixed.minWidth]).toEqual([free.bandHeight, free.minWidth])
  })

  it('has the picture at that width and a canvas with room for the longest of the times', () => {
    // Pictures of 40 pixels: `2.5` takes 36 of the canvas and `12.5` takes 48.
    expect(uniformCut(['2.5', '12.5'], { width: 640, height: 360 }, 40)).toEqual({ picture: { width: 40, height: 22 }, canvas: { width: 48, height: 44 } })
    expect(uniformCut(['12.5', '2.5'], { width: 640, height: 360 }, 40).canvas).toEqual({ width: 48, height: 44 })
    // A picture wider than every time is the width of the canvas.
    expect(uniformCut(['2.5', '12.5'], { width: 640, height: 360 }, 320)).toEqual({ picture: { width: 320, height: 180 }, canvas: { width: 320, height: 200 } })
  })

  it('gives a picture too wide to have a row at that width two rows, never none', () => {
    // At 40 pixels wide a picture of 1920x40 has five sixths of a row, which rounds to none.
    expect(uniformCut(['15', '45'], { width: 1920, height: 40 }, 40)).toEqual({ picture: { width: 40, height: 2 }, canvas: { width: 40, height: 24 } })
    expect(uniformCut(['15'], { width: 4000, height: 2 }, 1).picture).toEqual({ width: 1, height: 2 })
    // One with rows to spare keeps the rows its shape gives it.
    expect(uniformCut(['15'], { width: 1920, height: 200 }, 40).picture).toEqual({ width: 40, height: 4 })
  })

  it('is, for one frame, the size that frame comes out as by itself', () => {
    const picture = { width: 896, height: 504 }
    expect(uniformCut(['30'], picture, 449).canvas).toEqual(labelledSize('30', picture, 449))
    expect(uniformCut(['30'], picture, 449).picture).toEqual({ width: 449, height: 252 })
  })
})

describe('isWithin', () => {
  it('holds an image to the pixels it may have and to its longest side, each bound included', () => {
    const bounds = { maxPixels: 10_000, maxSide: 200 }
    expect(isWithin({ width: 100, height: 100 }, bounds)).toBe(true)
    expect(isWithin({ width: 200, height: 50 }, bounds)).toBe(true)
    expect(isWithin({ width: 101, height: 100 }, bounds)).toBe(false)
    expect(isWithin({ width: 201, height: 10 }, bounds)).toBe(false)
    expect(isWithin({ width: 10, height: 201 }, bounds)).toBe(false)
  })
})

describe('labelledSize', () => {
  it('is the picture at that width with its shape kept, under the band, rounded up to the grid of the canvas', () => {
    // 504 rows under a band of 28.
    expect(labelledSize('30', { width: 1920, height: 1080 }, 896)).toEqual({ width: 896, height: 532 })
    // An odd width: 252 rows under a band of 20, and the width rounded up to the grid.
    expect(labelledSize('30', { width: 896, height: 504 }, 449)).toEqual({ width: 452, height: 272 })
    // A height that is not even is rounded to the nearest even one: 15 * 65500 / 16 is 61406.25.
    expect(labelledSize('1', { width: 16, height: 65500 }, 15).height).toBe(61428)
  })

  it('is as wide as the text when the picture is narrower', () => {
    expect(labelledSize('86399.999', { width: 96, height: 54 }, 96)).toEqual({ width: 108, height: 76 })
    expect(labelledSize('86399.999', { width: 96, height: 54 }, 96).width).toBe(timeLabel('86399.999', 96).minWidth)
  })
})

describe('fitLabelledWidth', () => {
  const JPEG = 65500
  const roomy = { maxPixels: 4096 * 2304, maxSide: JPEG }

  it('leaves a frame as wide as asked when the picture and its band fit', () => {
    expect(fitLabelledWidth('30', { width: 640, height: 360 }, 640, roomy)).toBe(640)
    expect(fitLabelledWidth('30', { width: 1920, height: 1080 }, 896, roomy)).toBe(896)
  })

  it('narrows a picture as tall as a JPEG can be until the band fits above it', () => {
    const tall = { width: 16, height: JPEG }
    expect(labelledSize('30', tall, 16).height).toBe(65520)
    expect(fitLabelledWidth('30', tall, 16, roomy)).toBe(15)
    expect(labelledSize('30', tall, 15)).toEqual({ width: 32, height: 61428 })
  })

  it('narrows a picture that has every pixel an image may have, by the least that makes room for the band', () => {
    const full = { width: 1920, height: 1080 }
    const bounds = { maxPixels: 1920 * 1080, maxSide: JPEG }
    // 1920 wide the image would be 1920x1136.
    expect(fitLabelledWidth('30', full, 1920, bounds)).toBe(1868)
    const fitted = labelledSize('30', full, 1868)
    expect(fitted).toEqual({ width: 1868, height: 1108 })
    expect(fitted.width * fitted.height).toBeLessThanOrEqual(bounds.maxPixels)
    const wider = labelledSize('30', full, 1869)
    expect(wider.width * wider.height).toBeGreaterThan(bounds.maxPixels)
  })

  it('holds the width of the image to the longest side as well', () => {
    expect(fitLabelledWidth('1', { width: 640, height: 360 }, 640, { maxPixels: 4096 * 2304, maxSide: 200 })).toBe(200)
  })

  it('gives the width asked for when no width fits', () => {
    expect(fitLabelledWidth('30', { width: 1920, height: 1080 }, 1920, { maxPixels: 100, maxSide: JPEG })).toBe(1920)
  })
})
