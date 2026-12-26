/**
 * What the frame header of a JPEG says of its picture, read from the bytes
 * without decoding anything. `read_video` puts the thumbnails of an overview
 * on a sheet with ffmpeg's `tile`, which lays out pictures of one size and
 * one pixel format. Handed a picture that differs from the one before in
 * either, ffmpeg sets its filters up anew, the sheet starts over, and ffmpeg
 * still reads all of its input and exits with 0: the sheet then shows fewer
 * thumbnails than the read lists, each at the place of another.
 *
 * The thumbnails are cut so that they cannot differ. This module is the check
 * that they do not, made on the bytes about to be handed over, so that
 * whatever else may one day make them differ fails the read instead of
 * returning a sheet that tells of the wrong instants.
 * @module @neo/tool-fs/src/jpeg-frame
 */

/** The byte every marker starts with; a marker may be preceded by more of them. */
const MARKER_BYTE = 0xFF

/** The marker a JPEG starts with. */
const START_OF_IMAGE = 0xD8

/** The marker the coded picture starts at: a frame header comes ahead of it or not at all. */
const START_OF_SCAN = 0xDA

/** The marker a JPEG ends with. */
const END_OF_IMAGE = 0xD9

/** Bytes of a frame header ahead of its components: the bits of a sample, the height, the width and their count. */
const FRAME_FIXED_BYTES = 6

/** Bytes a frame header has for each component: its id, its sampling and its table. */
const FRAME_COMPONENT_BYTES = 3

/** How an image is told of when no frame header was read from it. */
const NO_FRAME = 'a JPEG without a frame header that can be read'

/** What the frame header of a JPEG says of its picture. */
export interface JpegFrame {
  /** Width of the picture in pixels. */
  width: number
  /** Height of the picture in pixels. */
  height: number
  /** Bits of each sample. */
  bits: number
  /**
   * How each component is sampled, horizontally by vertically, in the order of the file: `2x2`, `1x1`, `1x1` is a
   * picture with its colour at half the size each way (4:2:0), and three of `1x1` one with its colour at full size.
   */
  sampling: string[]
}

/**
 * Whether a marker starts a frame: the sixteen of that range, baseline and progressive among them, save the three
 * that are a table of codes, an extension and a table of arithmetic conditioning.
 * @param code - the second byte of the marker.
 * @returns true for a start of frame.
 */
function isFrameStart(code: number): boolean {
  return code >= 0xC0 && code <= 0xCF && code !== 0xC4 && code !== 0xC8 && code !== 0xCC
}

/**
 * Whether a marker stands alone, with no length and no content after it.
 * @param code - the second byte of the marker.
 * @returns true for a restart marker and for the temporary one.
 */
function standsAlone(code: number): boolean {
  return code === 0x01 || (code >= 0xD0 && code <= 0xD7)
}

/**
 * Read what a frame header says.
 * @param header - the content of the segment, after its length.
 * @returns the facts; undefined for a header shorter than the components it counts.
 */
function frameOf(header: DataView): JpegFrame | undefined {
  if (header.byteLength < FRAME_FIXED_BYTES) return undefined
  const components = header.getUint8(5)
  if (header.byteLength < FRAME_FIXED_BYTES + components * FRAME_COMPONENT_BYTES) return undefined
  const sampling = Array.from({ length: components }, (_, index) => {
    const factors = header.getUint8(FRAME_FIXED_BYTES + index * FRAME_COMPONENT_BYTES + 1)
    return `${factors >> 4}x${factors & 0x0F}`
  })
  return { width: header.getUint16(3), height: header.getUint16(1), bits: header.getUint8(0), sampling }
}

/**
 * Read the frame header of a JPEG: the first start of frame ahead of its coded picture.
 * @param data - the bytes of the image.
 * @returns what the header says; undefined for bytes that are no JPEG, for one cut short of its frame header, and
 *   for one without a frame header ahead of its picture.
 */
export function readJpegFrame(data: Uint8Array): JpegFrame | undefined {
  const bytes = new DataView(data.buffer, data.byteOffset, data.byteLength)
  if (bytes.byteLength < 2 || bytes.getUint8(0) !== MARKER_BYTE || bytes.getUint8(1) !== START_OF_IMAGE) return undefined
  let at = 2
  // A marker and the length of its segment are four bytes.
  while (at + 4 <= bytes.byteLength) {
    if (bytes.getUint8(at) !== MARKER_BYTE) return undefined
    const code = bytes.getUint8(at + 1)
    if (code === MARKER_BYTE) {
      at += 1
      continue
    }
    if (standsAlone(code)) {
      at += 2
      continue
    }
    if (code === START_OF_SCAN || code === END_OF_IMAGE) return undefined
    const length = bytes.getUint16(at + 2)
    const end = at + 2 + length
    // The length counts its own two bytes.
    if (length < 2 || end > bytes.byteLength) return undefined
    if (isFrameStart(code)) return frameOf(new DataView(data.buffer, data.byteOffset + at + 4, length - 2))
    at = end
  }
  return undefined
}

/**
 * The frame of a JPEG in words, for an error that tells two of them apart.
 * @param frame - what the frame header says.
 * @returns the size, the bits of a sample when they are not eight, and the sampling of each component.
 */
function frameText(frame: JpegFrame): string {
  const bits = frame.bits === 8 ? '' : `, ${frame.bits} bits a sample`
  return `${frame.width}x${frame.height} px${bits}, sampled ${frame.sampling.join(' ')}`
}

/**
 * Check that several JPEGs are pictures of one size and one pixel format, as
 * far as their frame headers say: the same width, height, bits, and number
 * and sampling of components.
 * @param images - the bytes of each image; one at least.
 * @returns undefined when they all are; otherwise what was found, each different frame once and in the order met,
 *   for the error of whoever needed them alike.
 */
export function unlikeFrames(images: readonly Uint8Array[]): string | undefined {
  const found = new Set(images.map((image) => {
    const frame = readJpegFrame(image)
    return frame === undefined ? NO_FRAME : frameText(frame)
  }))
  // One that cannot be read is not known to be like the others, alone on its sheet or not.
  if (found.size === 1 && !found.has(NO_FRAME)) return undefined
  return [...found].join('; ')
}
