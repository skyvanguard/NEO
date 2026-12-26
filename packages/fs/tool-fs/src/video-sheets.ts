/**
 * How the sheets of an overview read of `read_video` are laid out: thumbnails
 * of the sampled instants on a grid, several to an image. Everything here is a
 * pure function of sizes and counts: how many rows a sheet has, what it
 * measures, and how wide a thumbnail can be for a sheet to be an image that
 * may be made. `video-programs.ts` has ffmpeg put a sheet together, and
 * `video-overview.ts` stores the sheets and tells of them.
 *
 * All the thumbnails of a read are cut to one size, and encoded in one pixel
 * format: ffmpeg's `tile` starts a sheet over, without a word, when it is
 * handed a picture that differs from the one before in either.
 * @module @neo/tool-fs/src/video-sheets
 */

import { isWithin, uniformCut } from './time-label.ts'
import type { ImageBounds, PictureSize, UniformCut } from './time-label.ts'

/** Thumbnails in one row of a sheet. */
export const SHEET_COLUMNS = 4

/** Most thumbnails on one sheet: four rows of them. */
export const SHEET_MAX_TILES = 16

/** Pixels of black between two thumbnails, and between the thumbnails and the edge of the sheet. */
const SHEET_GAP_PIXELS = 4

/**
 * How many rows a sheet has: only the ones its thumbnails need.
 * @param tiles - how many thumbnails the sheet holds; at least one.
 * @returns the rows.
 */
export function sheetRows(tiles: number): number {
  return Math.ceil(tiles / SHEET_COLUMNS)
}

/**
 * The ffmpeg filter that lays the pictures it is handed on one sheet, left to
 * right and top to bottom. A last row that is not full is black to its end.
 * @param tiles - how many thumbnails the sheet holds; at least one.
 * @returns the filter.
 */
export function tileFilter(tiles: number): string {
  return `tile=${SHEET_COLUMNS}x${sheetRows(tiles)}:padding=${SHEET_GAP_PIXELS}:margin=${SHEET_GAP_PIXELS}:color=black`
}

/**
 * What a sheet measures.
 * @param tile - the size of each thumbnail, in pixels.
 * @param tiles - how many thumbnails the sheet holds; at least one.
 * @returns the size of the image {@link tileFilter} makes of them.
 */
export function sheetSize(tile: PictureSize, tiles: number): PictureSize {
  // A gap between every two thumbnails and one at each edge.
  const across = (count: number, side: number): number => count * side + (count + 1) * SHEET_GAP_PIXELS
  return { width: across(SHEET_COLUMNS, tile.width), height: across(sheetRows(tiles), tile.height) }
}

/**
 * Cut the thumbnails of a read to one size: the widest at which its fullest
 * sheet is still an image that may be made. A sheet that fits at the width
 * asked for can be pushed past a bound by the bands of its thumbnails and the
 * gaps between them; slightly narrower thumbnails then fit.
 * @param texts - the time written above each thumbnail of the read; at least one.
 * @param picture - the size of the video's picture.
 * @param maxWidth - the widest a thumbnail may be, in pixels; at least 1.
 * @param bounds - what a sheet may measure.
 * @returns the cut, at most `maxWidth` wide; that of `maxWidth` when no width fits, so that whoever takes the
 *   sheet refuses it in its own words.
 */
export function fitThumbnails(texts: readonly string[], picture: PictureSize, maxWidth: number, bounds: ImageBounds): UniformCut {
  const fullest = Math.min(texts.length, SHEET_MAX_TILES)
  for (let width = maxWidth; width >= 1; width -= 1) {
    const cut = uniformCut(texts, picture, width)
    if (isWithin(sheetSize(cut.canvas, fullest), bounds)) return cut
  }
  return uniformCut(texts, picture, maxWidth)
}
