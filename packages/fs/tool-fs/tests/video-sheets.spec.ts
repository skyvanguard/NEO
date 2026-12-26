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

  it('cuts the thumbnails for a sheet no wider than asked, its gaps included', () => {
    const cut = fitThumbnails(times(16), PICTURE, 1280, roomy)
    // The five gaps leave 1260 of the 1280 pixels: 315 a thumbnail, which is 312 on the grid a canvas is laid on.
    expect(cut).toEqual({ picture: { width: 312, height: 176 }, canvas: { width: 312, height: 196 } })
    expect(sheetSize(cut.canvas, 16)).toEqual({ width: 1268, height: 804 })
    // A sheet of 1300 pixels is the narrowest with thumbnails of 320.
    expect(fitThumbnails(times(16), PICTURE, 1300, roomy).picture).toEqual({ width: 320, height: 180 })
    expect(fitThumbnails(times(16), PICTURE, 1299, roomy).picture.width).toBe(316)
    // The widest sheet there is, of a picture wide enough for it.
    const widest = fitThumbnails(times(16), { width: 1920, height: 1080 }, 1920, roomy)
    expect(sheetSize(widest.canvas, 16)).toEqual({ width: 1908, height: 1172 })
  })

  it('never scales the picture of a thumbnail past that of the video', () => {
    const cut = fitThumbnails(['15', '45'], { width: 200, height: 100 }, 1280, roomy)
    expect(cut).toEqual({ picture: { width: 200, height: 100 }, canvas: { width: 200, height: 120 } })
  })

  it('lets a sheet come out wider than asked only where the times need more than a quarter of it', () => {
    // 35 pixels are a thumbnail's share of 160, and `12.5` takes 48.
    const cut = fitThumbnails(['2.5', '7.5', '12.5', '17.5'], PICTURE, 160, roomy)
    expect(cut).toEqual({ picture: { width: 35, height: 20 }, canvas: { width: 48, height: 40 } })
    expect(sheetSize(cut.canvas, 4).width).toBe(212)
    // `3599.5` takes 72 pixels, which a share of 75 holds: the sheet stays within the 320 asked for.
    expect(sheetSize(fitThumbnails(['3599.5', '12.5'], PICTURE, 320, roomy).canvas, 2).width).toBe(308)
    expect(sheetSize(fitThumbnails(['3599.5', '12.5'], PICTURE, 324, roomy).canvas, 2).width).toBe(324)
    // A width the gaps alone exceed still gives a thumbnail a pixel of picture.
    expect(fitThumbnails(['1'], PICTURE, 10, roomy).picture).toEqual({ width: 1, height: 2 })
  })

  it('narrows them by the least that keeps a full sheet within the pixels an image may have', () => {
    const cut = fitThumbnails(times(16), PICTURE, 1280, tight)
    expect(cut).toEqual({ picture: { width: 158, height: 88 }, canvas: { width: 160, height: 108 } })
    expect(sheetSize(cut.canvas, 16)).toEqual({ width: 660, height: 452 })
    // One pixel wider, the picture gains two rows and the sheet passes the bound.
    const wider = sheetSize(uniformCut(times(16), PICTURE, 159).canvas, 16)
    expect(wider.width * wider.height).toBeGreaterThan(tight.maxPixels)
  })

  it('goes by the fullest sheet of the read: a read of more than one sheet by a full one, a short read by its rows', () => {
    expect(fitThumbnails(times(40), PICTURE, 1280, tight)).toEqual(fitThumbnails(times(16), PICTURE, 1280, tight))
    // One row of four fits at the width asked for.
    expect(fitThumbnails(times(4), PICTURE, 1280, tight).picture.width).toBe(312)
  })

  it('holds the sheet to the longest side an image may have as well', () => {
    const cut = fitThumbnails(times(16), PICTURE, 1280, { maxPixels: 4096 * 2304, maxSide: 500 })
    expect(cut.picture.width).toBe(120)
    expect(sheetSize(cut.canvas, 16)).toEqual({ width: 500, height: 372 })
  })

  it('gives the widest cut when no sheet of any may be made', () => {
    expect(fitThumbnails(times(16), PICTURE, 1280, { maxPixels: 100, maxSide: 65500 }).picture.width).toBe(315)
  })
})
