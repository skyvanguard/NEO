/**
 * The time `read_video` writes above each frame, as ffmpeg filters. A model
 * that is handed several images ties each to an instant only by their order,
 * so every frame also carries its own time, in the digits the list ahead of
 * the images uses.
 *
 * The digits are drawn as filled boxes (`drawbox`) on a band added above the
 * picture (`pad`), both of which every ffmpeg build has. ffmpeg's `drawtext`
 * needs a font file on the host that runs it, and a build without fontconfig,
 * as the common Windows ones are, has no default to fall back on.
 * @module @neo/tool-fs/src/time-label
 */

/** The digits and the decimal point, five cells wide (the point one) and seven high; `1` is a lit cell. */
const GLYPHS: Readonly<Record<string, readonly string[]>> = {
  0: ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  1: ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  2: ['01110', '10001', '00001', '00010', '00100', '01000', '11111'],
  3: ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  4: ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  5: ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  6: ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  7: ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  8: ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  9: ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  '.': ['0', '0', '0', '0', '0', '0', '1'],
}

/** Picture width in pixels that one more pixel of cell size is added for. */
const WIDTH_PER_CELL_PIXEL = 300

/** Smallest cell, in pixels: a digit is then 10 by 14. */
const CELL_MIN_PIXELS = 2

/** Height of the band in cells: the seven of a glyph and one above and below it. */
const BAND_CELLS = 9

/** Cells between the text and the left edge, and at least that many after it. */
const SIDE_CELLS = 2

/** Cells between the text and the top of the band. */
const TOP_CELLS = 1

/**
 * What the canvas is rounded up to, in pixels each way. `pad` rounds its sizes
 * down to the chroma grid of the picture, which is at most four pixels, and
 * refuses a canvas that then comes out smaller than the picture.
 */
const CANVAS_GRID_PIXELS = 4

/** The filters that write a time above a frame, and the room they take. */
export interface TimeLabel {
  /** ffmpeg video filters, joined with commas, for after the filter that scales the frame. */
  filters: string
  /** Height in pixels of the band added above the picture. */
  bandHeight: number
  /** Narrowest the image comes out, in pixels: a narrower picture gets black to its right so the text is whole. */
  minWidth: number
}

/** Round a size up to the grid the canvas is laid on. */
function onGrid(pixels: number): number {
  return Math.ceil(pixels / CANVAS_GRID_PIXELS) * CANVAS_GRID_PIXELS
}

/**
 * The `drawbox` filters of one glyph: one box for each horizontal run of lit cells.
 * @param rows - the glyph, one string of cells per row.
 * @param left - the pixel column the glyph starts at.
 * @param cell - the size of a cell in pixels.
 * @returns the filters, top row first.
 */
function glyphBoxes(rows: readonly string[], left: number, cell: number): string[] {
  return rows.flatMap((row, line) => [...row.matchAll(/1+/g)].map(run =>
    `drawbox=x=${left + run.index * cell}:y=${(TOP_CELLS + line) * cell}:w=${run[0].length * cell}:h=${cell}:color=white:t=fill`))
}

/**
 * The filters that put a band above a frame and write a time on it. The cell
 * the digits are drawn with grows with the picture, so the text keeps its
 * share of it; the picture itself is not drawn over. The canvas is rounded up
 * to a multiple of four pixels each way, so an image can come out up to three
 * pixels wider and taller than the picture and the band together.
 * @param text - the time as digits, with a decimal point when it has decimals; any other character takes no room.
 * @param pictureWidth - the width in pixels the frame is scaled to.
 * @returns the filters and the room they take.
 */
export function timeLabel(text: string, pictureWidth: number): TimeLabel {
  const cell = Math.max(CELL_MIN_PIXELS, Math.round(pictureWidth / WIDTH_PER_CELL_PIXEL))
  const bandHeight = onGrid(BAND_CELLS * cell)
  const boxes: string[] = []
  let left = SIDE_CELLS * cell
  for (const character of text) {
    const rows = GLYPHS[character]
    if (rows === undefined) continue
    boxes.push(...glyphBoxes(rows, left, cell))
    // A glyph is followed by one empty cell.
    left += ((rows[0] as string).length + 1) * cell
  }
  const minWidth = onGrid(left + (SIDE_CELLS - 1) * cell)
  const canvas = `pad=w='${CANVAS_GRID_PIXELS}*ceil(max(iw,${minWidth})/${CANVAS_GRID_PIXELS})':h='${CANVAS_GRID_PIXELS}*ceil((ih+${bandHeight})/${CANVAS_GRID_PIXELS})':x=0:y=${bandHeight}:color=black`
  return { filters: [canvas, ...boxes].join(','), bandHeight, minWidth }
}
