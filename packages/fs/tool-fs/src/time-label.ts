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
 *
 * The band makes the image larger than the picture, so the module also says
 * how wide a frame can be for the two together to stay within what an image
 * may measure, and how to cut several frames to one size, which the sheets of
 * an overview need.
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

/**
 * Fewest rows a scaled picture has, in pixels. Scaled to a width, a very wide picture comes to no rows at all: at
 * 40 pixels wide a picture of 1920x40 has less than one. ffmpeg's `scale` takes a height of 0 to mean that of its
 * input, which is no size a canvas was made for.
 */
const PICTURE_MIN_ROWS = 2

/** The room a time takes above a frame. */
interface LabelRoom {
  /** Height in pixels of the band added above the picture. */
  bandHeight: number
  /** Narrowest the image comes out, in pixels: a narrower picture gets black to its right so the text is whole. */
  minWidth: number
}

/** The filters that write a time above a frame, and the room they take. */
export interface TimeLabel extends LabelRoom {
  /** ffmpeg video filters, joined with commas, for after the filter that scales the frame. */
  filters: string
}

/** A size in pixels. */
export interface PictureSize {
  width: number
  height: number
}

/** How frames are cut when every one of them has to come out the same size, whatever its time. */
export interface UniformCut {
  /** The size in pixels the picture of each frame is scaled to. */
  picture: PictureSize
  /** The size in pixels of each image: the picture, the band above it, and black beside a picture narrower than the longest time. */
  canvas: PictureSize
}

/** The most an image may measure. */
export interface ImageBounds {
  /** The most pixels it may have in all. */
  maxPixels: number
  /** The most pixels it may have along either side. */
  maxSide: number
}

/** Round a size up to the grid the canvas is laid on. */
function onGrid(pixels: number): number {
  return Math.ceil(pixels / CANVAS_GRID_PIXELS) * CANVAS_GRID_PIXELS
}

/** The size of a cell in pixels, for a picture of the given width. */
function cellFor(pictureWidth: number): number {
  return Math.max(CELL_MIN_PIXELS, Math.round(pictureWidth / WIDTH_PER_CELL_PIXEL))
}

/**
 * The room a time takes above a picture of a given width.
 * @param text - the time; a character without a glyph takes no room.
 * @param pictureWidth - the width in pixels the frame is scaled to.
 * @returns the height of the band and the narrowest the image comes out.
 */
function labelRoom(text: string, pictureWidth: number): LabelRoom {
  const cell = cellFor(pictureWidth)
  // Each glyph is followed by one empty cell, which stands in for one of the cells at the right edge.
  let cells = 2 * SIDE_CELLS - 1
  for (const character of text) {
    const rows = GLYPHS[character]
    if (rows !== undefined) cells += (rows[0] as string).length + 1
  }
  return { bandHeight: onGrid(BAND_CELLS * cell), minWidth: onGrid(cells * cell) }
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
 * @param canvas - the size the image is to have, for a frame cut to a size it shares with others; it holds the
 *   picture and the band. Without one the canvas follows the picture ffmpeg hands the filters.
 * @returns the filters and the room they take.
 */
export function timeLabel(text: string, pictureWidth: number, canvas?: PictureSize): TimeLabel {
  const cell = cellFor(pictureWidth)
  const { bandHeight, minWidth } = labelRoom(text, pictureWidth)
  const boxes: string[] = []
  let left = SIDE_CELLS * cell
  for (const character of text) {
    const rows = GLYPHS[character]
    if (rows === undefined) continue
    boxes.push(...glyphBoxes(rows, left, cell))
    // A glyph is followed by one empty cell.
    left += ((rows[0] as string).length + 1) * cell
  }
  const size = canvas === undefined
    ? `w='${CANVAS_GRID_PIXELS}*ceil(max(iw,${minWidth})/${CANVAS_GRID_PIXELS})':h='${CANVAS_GRID_PIXELS}*ceil((ih+${bandHeight})/${CANVAS_GRID_PIXELS})'`
    : `w=${canvas.width}:h=${canvas.height}`
  return { filters: [`pad=${size}:x=0:y=${bandHeight}:color=black`, ...boxes].join(','), bandHeight, minWidth }
}

/**
 * One size for several frames of a video scaled to the same width: the size
 * ffmpeg's `scale=w=<width>:h=-2` gives the picture, never less than two rows
 * of it, and a canvas with room for the band and for the longest of the times.
 * @param texts - the time written above each frame.
 * @param picture - the size of the video's picture.
 * @param width - the width in pixels the frames are scaled to.
 * @returns the size of the scaled picture and of the image around it.
 */
export function uniformCut(texts: readonly string[], picture: PictureSize, width: number): UniformCut {
  // `-2` keeps the shape of the picture and rounds its height to an even number of rows.
  const height = Math.max(PICTURE_MIN_ROWS, 2 * Math.round(width * picture.height / (2 * picture.width)))
  const rooms = texts.map(text => labelRoom(text, width))
  const widest = Math.max(width, ...rooms.map(room => room.minWidth))
  // The band follows the width alone.
  return { picture: { width, height }, canvas: { width: onGrid(widest), height: onGrid(height + labelRoom('', width).bandHeight) } }
}

/**
 * The size of the image a frame comes out as, once it is scaled to a width
 * with ffmpeg's `scale=w=<width>:h=-2` and passed through the filters of
 * {@link timeLabel} for that width.
 * @param text - the time written above the frame.
 * @param picture - the size of the video's picture.
 * @param width - the width in pixels the frame is scaled to.
 * @returns the size of the image, band included.
 */
export function labelledSize(text: string, picture: PictureSize, width: number): PictureSize {
  return uniformCut([text], picture, width).canvas
}

/**
 * Whether an image of a size is one that may be made.
 * @param size - the size of the image.
 * @param bounds - what an image may measure.
 * @returns true when neither side nor the pixels in all pass a bound.
 */
export function isWithin(size: PictureSize, bounds: ImageBounds): boolean {
  return Math.max(size.width, size.height) <= bounds.maxSide && size.width * size.height <= bounds.maxPixels
}

/**
 * The widest a frame can be scaled to for the picture and the band above it
 * to stay, together, within what an image may measure. A picture that fits by
 * itself can be pushed past a bound by its band; a slightly smaller picture
 * then fits with it.
 * @param text - the time written above the frame.
 * @param picture - the size of the video's picture.
 * @param maxWidth - the widest the frame may be, in pixels; at least 1.
 * @param bounds - what the image may measure.
 * @returns the width, at most `maxWidth`; `maxWidth` itself when no width fits, so that whoever takes the image
 *   refuses it in its own words.
 */
export function fitLabelledWidth(text: string, picture: PictureSize, maxWidth: number, bounds: ImageBounds): number {
  for (let width = maxWidth; width >= 1; width -= 1) {
    if (isWithin(labelledSize(text, picture, width), bounds)) return width
  }
  return maxWidth
}
