/**
 * The time `read_video` writes above a frame: the ffmpeg filters that add the
 * band and draw the digits, and the room they take. `read-video.e2e.ts` runs
 * them through the host's ffmpeg.
 */

import { describe, expect, it } from 'vitest'
import { timeLabel } from '../src/time-label.ts'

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
