/**
 * How the sheets of an overview are laid out: the rows a sheet has, the filter
 * that fills it, what it measures, and how wide a thumbnail can be for a sheet
 * to be an image that may be made. `read-video.e2e.ts` checks the sizes
 * against the sheets the host's ffmpeg makes.
 */

import { describe, expect, it } from 'vitest'
import { uniformCut } from '../src/time-label.ts'
import { fitThumbnails, SHEET_COLUMNS, SHEET_MAX_TILES, sheetRows, sheetSize, tileFilter } from '../src/video-sheets.ts'

const PICTURE = { width: 640, height: 360 }

/** The times above the thumbnails of a read: every one two digits. */
function times(count: number): string[] {
  return Array.from({ length: count }, () => '30')
}

describe('the layout of a sheet', () => {
  it('has four columns, and four rows when it is full', () => {
    expect(SHEET_COLUMNS).toBe(4)
    expect(SHEET_MAX_TILES).toBe(16)
    expect([1, 4, 5, 8, 9, 16].map(sheetRows)).toEqual([1, 1, 2, 2, 3, 4])
  })

  it('is filled left to right and top to bottom, with only the rows its thumbnails need', () => {
    expect(tileFilter(16)).toBe('tile=4x4:padding=4:margin=4:color=black')
    expect(tileFilter(5)).toBe('tile=4x2:padding=4:margin=4:color=black')
    expect(tileFilter(1)).toBe('tile=4x1:padding=4:margin=4:color=black')
  })

  it('measures its thumbnails, four pixels between every two of them and four around them all', () => {
    const thumbnail = { width: 320, height: 200 }
    expect(sheetSize(thumbnail, 16)).toEqual({ width: 1300, height: 820 })
    expect(sheetSize(thumbnail, 6)).toEqual({ width: 1300, height: 412 })
    // A sheet of one thumbnail is as wide as any other: its other three cells are black.
    expect(sheetSize(thumbnail, 1)).toEqual({ width: 1300, height: 208 })
  })
})

describe('fitThumbnails', () => {
  const roomy = { maxPixels: 4096 * 2304, maxSide: 65500 }
  const tight = { maxPixels: 300_000, maxSide: 65500 }

  it('leaves the thumbnails as wide as asked when a full sheet of them fits', () => {
    const cut = fitThumbnails(times(16), PICTURE, 320, roomy)
    expect(cut).toEqual({ picture: { width: 320, height: 180 }, canvas: { width: 320, height: 200 } })
    // A quarter of the widest sheet, of a picture wide enough for it.
    const widest = fitThumbnails(times(16), { width: 1920, height: 1080 }, 480, roomy)
    expect(sheetSize(widest.canvas, 16)).toEqual({ width: 1940, height: 1188 })
  })

  it('narrows them by the least that keeps a full sheet within the pixels an image may have', () => {
    const cut = fitThumbnails(times(16), PICTURE, 320, tight)
    expect(cut).toEqual({ picture: { width: 158, height: 88 }, canvas: { width: 160, height: 108 } })
    expect(sheetSize(cut.canvas, 16)).toEqual({ width: 660, height: 452 })
    // One pixel wider, the picture gains two rows and the sheet passes the bound.
    const wider = sheetSize(uniformCut(times(16), PICTURE, 159).canvas, 16)
    expect(wider.width * wider.height).toBeGreaterThan(tight.maxPixels)
  })

  it('goes by the fullest sheet of the read: a read of more than one sheet by a full one, a short read by its rows', () => {
    expect(fitThumbnails(times(40), PICTURE, 320, tight)).toEqual(fitThumbnails(times(16), PICTURE, 320, tight))
    // One row of four fits at the width asked for.
    expect(fitThumbnails(times(4), PICTURE, 320, tight).picture.width).toBe(320)
  })

  it('holds the sheet to the longest side an image may have as well', () => {
    const cut = fitThumbnails(times(16), PICTURE, 320, { maxPixels: 4096 * 2304, maxSide: 500 })
    expect(cut.picture.width).toBe(120)
    expect(sheetSize(cut.canvas, 16)).toEqual({ width: 500, height: 372 })
  })

  it('gives the width asked for when no width fits', () => {
    expect(fitThumbnails(times(16), PICTURE, 320, { maxPixels: 100, maxSide: 65500 }).picture.width).toBe(320)
  })
})
