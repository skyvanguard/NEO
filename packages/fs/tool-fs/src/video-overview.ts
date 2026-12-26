/**
 * An overview read of `read_video`: the sampled instants as thumbnails on
 * sheets, several to an image, so that a long video can be looked over for a
 * fraction of the images its frames would take, and the range where something
 * happens read closely afterwards.
 *
 * A thumbnail is a frame like any other of a read, placed the same way and
 * with its time in a band above the picture, only smaller. Thumbnails are
 * never stored: the sheets are what goes to the attachment service and to the
 * model, so the deployment's limits on images are limits on sheets.
 * `video-sheets.ts` lays a sheet out and `video-programs.ts` has ffmpeg put it
 * together; this module stores the sheets and tells which instant is where.
 * @module @neo/tool-fs/src/video-overview
 */

import { basename } from 'node:path'
import type { AttachmentStore } from '@neo/attachment'
import type { Transcript } from './audio-speech.ts'
import type { MediaJob } from './media-programs.ts'
import { imageValueFromRef } from './read-image.ts'
import type { ImageReadValue } from './read-image.ts'
import type { UniformCut } from './time-label.ts'
import { frameSpan, secondsText, spanText } from './video-frames.ts'
import type { FrameSample, FrameSpan } from './video-frames.ts'
import { grabFrame, JPEG_MAX_SIDE, tileSheet } from './video-programs.ts'
import type { FrameSize } from './video-programs.ts'
import { fitThumbnails, SHEET_COLUMNS, SHEET_MAX_TILES, sheetRows } from './video-sheets.ts'
import { listOpening, timeline } from './video-speech.ts'
import type { ImageListing } from './video-speech.ts'

/** Thumbnails an overview returns when the call names no count: one full sheet. */
export const OVERVIEW_DEFAULT_FRAMES = SHEET_MAX_TILES

/** Most thumbnails one overview returns: four full sheets. */
export const OVERVIEW_MAX_FRAMES = 4 * SHEET_MAX_TILES

/** Width in pixels of a sheet when the call names none: a thumbnail is then 320 wide. */
export const OVERVIEW_DEFAULT_WIDTH = 1280

/** One stored sheet of an overview. */
export interface StoredSheet {
  /** The stored image of the sheet, shaped like `read_image`'s. */
  image: ImageReadValue['image']
  /**
   * How many thumbnails a row holds. The thumbnail at index `i` of `tiles` is in row `floor(i / columns)` and
   * column `i % columns` of the sheet, both counted from 0.
   */
  columns: number
  /** When each thumbnail was on screen, in the order they are read on the sheet: left to right, then top to bottom. */
  tiles: FrameSpan[]
}

/** The thumbnails of one sheet, as the envelope tells of them. */
export interface SheetTiles {
  /** When each thumbnail was on screen, in the order they are read on the sheet. */
  tiles: readonly FrameSpan[]
}

/** One thumbnail on its way to a sheet. */
interface Thumbnail {
  /** When it was on screen. */
  span: FrameSpan
  /** Its JPEG bytes. */
  data: Uint8Array
}

/**
 * Decode the thumbnails of a read, a sheet's worth at a time, so that no more
 * of them are held than one sheet takes.
 * @param job - the programs, guards and refusal wording of this call.
 * @param samples - the frames to decode, in ascending order.
 * @param cut - the one size every thumbnail is cut to.
 * @param maxBytes - the most bytes one image may have.
 * @yields the thumbnails of each sheet, in order; a frame the decoder gives no picture for is left out.
 */
async function* sheetsOf(job: MediaJob, samples: readonly FrameSample[], cut: UniformCut, maxBytes: number): AsyncGenerator<Thumbnail[]> {
  let sheet: Thumbnail[] = []
  for (const sample of samples) {
    const data = await grabFrame(job, sample, cut, maxBytes)
    if (data.byteLength === 0) continue
    sheet.push({ span: frameSpan(sample), data })
    if (sheet.length < SHEET_MAX_TILES) continue
    yield sheet
    sheet = []
  }
  if (sheet.length > 0) yield sheet
}

/**
 * Decode each sampled frame as a thumbnail, put the thumbnails on sheets and
 * commit the sheets as images, within what the deployment accepts for one
 * image and for one message. The width asked for is that of a sheet: a
 * thumbnail is a quarter of it, never wider than the video's own picture, and
 * narrower by as much as it takes for the fullest sheet to be an image that
 * may be made.
 * @param job - the programs, guards and refusal wording of this call.
 * @param samples - the frames to decode, in ascending order.
 * @param size - the width of a sheet, and what bounds its image.
 * @param attachments - where the sheets are stored, and the limits they must fit.
 * @returns the stored sheets, in order; none when no frame gave a picture.
 */
export async function storeSheets(
  job: MediaJob, samples: readonly FrameSample[], size: FrameSize, attachments: AttachmentStore,
): Promise<StoredSheet[]> {
  const { maxImageBytes, maxMessageImageBytes } = attachments.imageLimits
  const widest = Math.min(Math.floor(size.width / SHEET_COLUMNS), size.video.width)
  const times = samples.map(sample => secondsText(sample.atSeconds))
  const cut = fitThumbnails(times, size.video, widest, { maxPixels: size.maxPixels, maxSide: JPEG_MAX_SIDE })
  const sheets: StoredSheet[] = []
  let messageBytes = 0
  for await (const thumbnails of sheetsOf(job, samples, cut, maxImageBytes)) {
    const data = await tileSheet(job, thumbnails.map(thumbnail => thumbnail.data), maxImageBytes)
    messageBytes += data.byteLength
    if (messageBytes > maxMessageImageBytes) {
      throw new Error(`${job.refusal}: its sheets exceed the ${maxMessageImageBytes} bytes of images this deployment accepts in one message; ask for fewer frames or a smaller width`)
    }
    // Persist before returning: every image block must reference a durably committed object.
    const ref = await attachments.saveImage({ data, mediaType: 'image/jpeg', name: `${basename(job.displayPath)} overview ${sheets.length + 1}.jpg` })
    sheets.push({ image: imageValueFromRef(ref), columns: SHEET_COLUMNS, tiles: thumbnails.map(thumbnail => thumbnail.span) })
  }
  return sheets
}

/**
 * How the envelope of an overview announces its sheets and lists the times of
 * their thumbnails. Without speech the times are listed a row to a line, which
 * is how they lie on the sheet. With speech every thumbnail has a line of its
 * own, named by where it is, so that the lines of what is said fall between
 * them in the order of the video.
 * @param sheets - the thumbnails of each sheet, in the order the sheets follow as images; one thumbnail at least.
 * @param transcript - what is said in the range, when it was transcribed.
 * @returns the announcement and the list.
 */
export function overviewListing(sheets: readonly SheetTiles[], transcript: Transcript | undefined): ImageListing {
  const count = sheets.reduce((total, sheet) => total + sheet.tiles.length, 0)
  const isOne = sheets.length === 1
  const thumbnails = count === 1 ? '1 thumbnail follows' : `${count} thumbnails follow`
  const reading = `of ${SHEET_COLUMNS} columns read left to right and top to bottom`
  const announced = isOne
    ? `${thumbnails} on 1 image, a sheet ${reading}, each with its time in seconds in a band above its picture`
    : `${thumbnails} on ${sheets.length} images, in this order, each a sheet ${reading}, each thumbnail with its time in seconds in a band above its picture`
  // One sheet needs no number: there is no other to tell it from.
  const sheetOf = (sheet: number): string => (isOne ? '' : `sheet ${sheet + 1}, `)
  if (transcript === undefined || transcript.segments.length === 0) {
    const lines = sheets.flatMap((sheet, index) => Array.from({ length: sheetRows(sheet.tiles.length) }, (_, row) => {
      const times = sheet.tiles.slice(row * SHEET_COLUMNS, (row + 1) * SHEET_COLUMNS).map(spanText)
      return `${sheetOf(index)}row ${row + 1}: ${times.join(', ')}`
    }))
    return { following: `${announced}. Their times, by ${isOne ? '' : 'sheet and '}row:`, lines }
  }
  const named = sheets.flatMap((sheet, index) => sheet.tiles.map((tile, place) => ({
    atSeconds: tile.atSeconds,
    line: `${sheetOf(index)}row ${Math.floor(place / SHEET_COLUMNS) + 1}, column ${place % SHEET_COLUMNS + 1}: ${spanText(tile)}`,
  })))
  const shown = `the thumbnails, each by its ${isOne ? '' : 'sheet, '}row and column`
  return { following: `${announced}${listOpening(shown, transcript)}`, lines: timeline(named, transcript) }
}
