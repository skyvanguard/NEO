/**
 * An overview read of `read_video`, over the REAL local filesystem and
 * attachment store with a scripted subprocess service standing in for ffprobe
 * and ffmpeg: the thumbnails and the sheets they are put on, the envelope that
 * says which instant is where, the limits a sheet must fit, and the sheets
 * that cannot be put together. `video-sheets.spec.ts` covers the layout, and
 * `read-video.e2e.ts` runs the real ffmpeg.
 */

import { describe, expect, it, vi } from 'vitest'
import { RUN_CODE_NAME } from '@neo/tools'
import { formatVideoReadOutput, VIDEO_MAX_PIXELS } from '../src/read-video.ts'
import type { VideoReadValue } from '../src/read-video.ts'
import { fitThumbnails } from '../src/video-sheets.ts'
import { film, SPEECH } from './read-audio-kit.ts'
import {
  ABORTED, agentOn, call, clip, clipWith, CONFINED, defaultRun, FakeRuntime, grabs, isGrab, isTiling, JPEG_16X16, NO_CHANGE, PROBED,
  readVideo, setup, text, tiles, useVideoWorkspace,
} from './read-video-kit.ts'
import type { FakeSubprocess } from './read-video-kit.ts'

useVideoWorkspace()

/** How the envelope announces the thumbnails of a read that fit on one sheet. */
function onOneSheet(count: number): string {
  return `${count} thumbnails follow on 1 image, a sheet of 4 columns read left to right and top to bottom, each with its time in seconds in a band above its picture`
}

/** How the envelope announces the thumbnails of a read that take several sheets. */
function onSheets(count: number, sheets: number): string {
  return `${count} thumbnails follow on ${sheets} images, in this order, each a sheet of 4 columns read left to right and top to bottom, `
    + 'each thumbnail with its time in seconds in a band above its picture'
}

/** What the envelope of a read of the healthy clip opens with. */
function opening(path: string): string[] {
  return [`<path>${path}</path>`, '<type>video</type>', '<content>', 'h264 video, 640x360 px, 25 fps, 60 s, no audio track', NO_CHANGE]
}

/**
 * Check that every thumbnail is cut to one size: its picture scaled to that size exactly, converted to the one pixel
 * format with square pixels, and laid under its band on one canvas.
 * @param filters - the filters of each thumbnail.
 * @param picture - the width and height every picture is scaled to.
 * @param canvas - the width and height of every thumbnail, band included.
 */
function expectCut(filters: readonly string[], picture: readonly [number, number], canvas: readonly [number, number]): void {
  const cut = `scale=w=${picture[0]}:h=${picture[1]},format=yuvj420p,setsar=1,pad=w=${canvas[0]}:h=${canvas[1]}:x=0:y=20:color=black,drawbox=`
  for (const filter of filters) expect(filter.slice(0, cut.length)).toBe(cut)
}

/** The filters of every frame decoded so far, in order. */
function filtersOf(subprocess: FakeSubprocess): string[] {
  return subprocess.spawns.filter(isGrab).map(spec => spec.argv[spec.argv.indexOf('-vf') + 1] as string)
}

/** How many thumbnails a sheet was handed, counted in the bytes it read. */
function thumbnailsFed(subprocess: FakeSubprocess): number[] {
  return subprocess.fed.map(fed => fed.byteLength / JPEG_16X16.byteLength)
}

/** The refusal of a sheet ffmpeg did not put together. */
function unsheeted(path: string, reason = ''): string {
  return `cannot read "${path}" as a video: its thumbnails could not be put on a sheet${reason}`
}

describe('formatVideoReadOutput for an overview', () => {
  const sixteen = Array.from({ length: 16 }, (_, index) => ({ atSeconds: index * 2 }))

  it('lists the times of the thumbnails of one sheet a row to a line, as they lie on it', () => {
    const shown = [{ atSeconds: 5 }, { atSeconds: 15 }, { atSeconds: 20, untilSeconds: 35 }, { atSeconds: 40 }, { atSeconds: 50 }]
    expect(formatVideoReadOutput('/w/clip.mp4', PROBED, [], { cuts: [] }, false, [{ tiles: shown }])).toBe([
      ...opening('/w/clip.mp4'),
      `${onOneSheet(5)}. Their times, by row:`,
      'row 1: 5 s, 15 s, 20 s to 35 s (unchanged), 40 s',
      'row 2: 50 s',
      '</content>',
    ].join('\n'))
  })

  it('numbers the sheets when there are several, in the order they follow as images', () => {
    const sheets = [{ tiles: sixteen }, { tiles: [{ atSeconds: 40 }, { atSeconds: 50 }] }]
    expect(formatVideoReadOutput('/w/clip.mp4', PROBED, [], { cuts: [] }, false, sheets)).toBe([
      ...opening('/w/clip.mp4'),
      `${onSheets(18, 2)}. Their times, by sheet and row:`,
      'sheet 1, row 1: 0 s, 2 s, 4 s, 6 s',
      'sheet 1, row 2: 8 s, 10 s, 12 s, 14 s',
      'sheet 1, row 3: 16 s, 18 s, 20 s, 22 s',
      'sheet 1, row 4: 24 s, 26 s, 28 s, 30 s',
      'sheet 2, row 1: 40 s, 50 s',
      '</content>',
    ].join('\n'))
  })

  it('announces a single thumbnail as one', () => {
    const envelope = formatVideoReadOutput('/w/clip.mp4', PROBED, [], {}, false, [{ tiles: [{ atSeconds: 30 }] }])
    expect(envelope).toContain(
      '\n1 thumbnail follows on 1 image, a sheet of 4 columns read left to right and top to bottom, each with its time in seconds in a band above its picture. '
      + 'Their times, by row:\nrow 1: 30 s\n</content>',
    )
  })

  describe('with what is said in the range', () => {
    const filmed = { ...PROBED, hasAudio: true }
    const range = { startSeconds: 0, endSeconds: 60 }
    const segments = [
      { startSeconds: 0.25, endSeconds: 4.5, text: 'Buenos días a todos.' },
      // Listed at 5 s like the first thumbnail: the thumbnail goes first.
      { startSeconds: 5.04, endSeconds: 9.75, text: 'Empezamos con el informe.' },
      { startSeconds: 41, endSeconds: 48, text: 'Y eso es todo.' },
    ]

    it('gives every thumbnail a line of its own, named by its row and column, among the lines of speech', () => {
      const shown = [{ atSeconds: 5 }, { atSeconds: 15 }, { atSeconds: 20, untilSeconds: 35 }, { atSeconds: 40 }, { atSeconds: 50 }]
      expect(formatVideoReadOutput('/w/clip.mp4', filmed, [], { transcript: { range, segments } }, true, [{ tiles: shown }])).toBe([
        '<path>/w/clip.mp4</path>',
        '<type>video</type>',
        '<content>',
        'h264 video, 640x360 px, 25 fps, 60 s, with an audio track',
        `${onOneSheet(5)}. Below, by time: the thumbnails, each by its row and column, and what is said from 0 s to 60 s, each line in brackets at the second it starts:`,
        '[0.3] Buenos días a todos.',
        'row 1, column 1: 5 s',
        '[5] Empezamos con el informe.',
        'row 1, column 2: 15 s',
        'row 1, column 3: 20 s to 35 s (unchanged)',
        'row 1, column 4: 40 s',
        '[41] Y eso es todo.',
        'row 2, column 1: 50 s',
        '</content>',
      ].join('\n'))
    })

    it('names the sheet as well when there are several', () => {
      const sheets = [{ tiles: sixteen }, { tiles: [{ atSeconds: 40 }, { atSeconds: 50 }] }]
      const envelope = formatVideoReadOutput('/w/clip.mp4', filmed, [], { transcript: { range, segments } }, true, sheets)
      expect(envelope).toContain(
        `${onSheets(18, 2)}. Below, by time: the thumbnails, each by its sheet, row and column, and what is said from 0 s to 60 s, each line in brackets at the second it starts:`
        + '\nsheet 1, row 1, column 1: 0 s\n[0.3] Buenos días a todos.\nsheet 1, row 1, column 2: 2 s\nsheet 1, row 1, column 3: 4 s\n[5] Empezamos con el informe.\nsheet 1, row 1, column 4: 6 s\n',
      )
      expect(envelope).toContain('\nsheet 1, row 4, column 4: 30 s\nsheet 2, row 1, column 1: 40 s\n[41] Y eso es todo.\nsheet 2, row 1, column 2: 50 s\n</content>')
    })

    it('keeps the rows when nothing is said in the range, and says that nothing is', () => {
      const envelope = formatVideoReadOutput('/w/clip.mp4', filmed, [], { transcript: { range, segments: [] } }, true, [{ tiles: [{ atSeconds: 30 }, { atSeconds: 45 }] }])
      expect(envelope).toContain(`with an audio track\nNo speech was found from 0 s to 60 s.\n${onOneSheet(2)}. Their times, by row:\nrow 1: 30 s, 45 s\n</content>`)
    })
  })
})

describe('an overview read', () => {
  it('returns sixteen thumbnails on one sheet no wider than 1280 pixels, unless told otherwise', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe([
      ...opening(path),
      `${onOneSheet(16)}. Their times, by row:`,
      'row 1: 1.875 s, 5.625 s, 9.375 s, 13.125 s',
      'row 2: 16.875 s, 20.625 s, 24.375 s, 28.125 s',
      'row 3: 31.875 s, 35.625 s, 39.375 s, 43.125 s',
      'row 4: 46.875 s, 50.625 s, 54.375 s, 58.125 s',
      '</content>',
    ].join('\n'))
    // The sheet is the one image of the result: no thumbnail is stored or returned by itself.
    expect(result.content.map(block => block.type)).toEqual(['text', 'image'])
    // Every thumbnail is a frame with its time above it, on a canvas with room for the band. The five gaps of four
    // pixels leave 315 of the 1280 to each, which is 312 on the grid a canvas is laid on: the sheet is 1268 wide.
    const filters = filtersOf(subprocess)
    expect(filters).toHaveLength(16)
    expectCut(filters, [312, 176], [312, 196])
    // ffmpeg reads the thumbnails from its standard input, under the cap, on one thread a stage, and may open nothing else.
    const tiling = subprocess.spawns.filter(isTiling)
    expect(tiling.map(spec => [...spec.argv])).toEqual([[
      ...CONFINED, '/usr/bin/ffmpeg', '-filter_threads', '1',
      '-hide_banner', '-v', 'error', '-protocol_whitelist', 'pipe', '-max_pixels', String(VIDEO_MAX_PIXELS), '-threads', '1',
      '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0', '-an', '-sn', '-dn',
      '-vf', 'tile=4x4:padding=4:margin=4:color=black', '-frames:v', '1',
      '-threads', '1', '-c:v', 'mjpeg', '-q:v', '4', '-f', 'image2pipe', 'pipe:1',
    ]])
    expect(subprocess.spawns.at(-1)).toBe(tiling[0])
    expect(subprocess.fed).toEqual([Buffer.concat(Array.from({ length: 16 }, () => JPEG_16X16))])
    // No other program of a read has a standard input.
    expect(subprocess.spawns.map(spec => spec.stdio.stdin)).toEqual([...Array.from({ length: subprocess.spawns.length - 1 }, () => 'ignore'), 'pipe'])
  })

  it('starts a new sheet after sixteen thumbnails, and gives the last one only the rows it needs', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 21 })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe([
      ...opening(path),
      `${onSheets(21, 2)}. Their times, by sheet and row:`,
      'sheet 1, row 1: 1.429 s, 4.286 s, 7.143 s, 10 s',
      'sheet 1, row 2: 12.857 s, 15.714 s, 18.571 s, 21.429 s',
      'sheet 1, row 3: 24.286 s, 27.143 s, 30 s, 32.857 s',
      'sheet 1, row 4: 35.714 s, 38.571 s, 41.429 s, 44.286 s',
      'sheet 2, row 1: 47.143 s, 50 s, 52.857 s, 55.714 s',
      'sheet 2, row 2: 58.571 s',
      '</content>',
    ].join('\n'))
    expect(result.content.map(block => block.type)).toEqual(['text', 'image', 'image'])
    const tiling = subprocess.spawns.filter(isTiling)
    expect(tiling.map(spec => spec.argv[spec.argv.indexOf('-vf') + 1])).toEqual(['tile=4x4:padding=4:margin=4:color=black', 'tile=4x2:padding=4:margin=4:color=black'])
    expect(thumbnailsFed(subprocess)).toEqual([16, 5])
    // The first sheet is put together before the thumbnails of the second are decoded: one sheet's worth is held at a time.
    expect(subprocess.spawns.filter(spec => isGrab(spec) || isTiling(spec)).map(isTiling).indexOf(true)).toBe(16)
  })

  it('hands a program the sheets, and which instant is where on each', async () => {
    await clip()
    const { ctx, subprocess } = await setup({ toolMode: 'code' })
    subprocess.handler = clipWith([0, 10, 20, 30, 40, 50])
    const runtime = ctx.codeRuntime as FakeRuntime
    runtime.behavior = async request => ({
      logs: [],
      value: await request.bindings[0]!.functions.read_video!({ file_path: 'clip.mp4', overview: true, frames: 12 }),
    })
    const result = await call(ctx, RUN_CODE_NAME, { code: 'return await tools.read_video(args)', description: 'Look a clip over' }, agentOn('vision-model'))
    expect(result.isError).toBe(false)
    const value = JSON.parse(text(result).slice(text(result).indexOf('{'))) as VideoReadValue
    // An overview has no image per frame: its images are its sheets.
    expect(value.frames).toEqual([])
    const [sheet] = value.sheets ?? []
    expect(sheet?.image.attachmentId).toMatch(/^sha256:/)
    expect(value.sheets).toEqual([{
      image: { attachmentId: sheet?.image.attachmentId, mediaType: 'image/jpeg', bytes: JPEG_16X16.byteLength, width: 16, height: 16, name: 'clip.mp4 overview 1.jpg' },
      columns: 4,
      // Six frames answer for the twelve instants: the thumbnail at index 4 is in row 1, column 0.
      tiles: [
        { atSeconds: 2.5, untilSeconds: 7.5 }, { atSeconds: 12.5, untilSeconds: 17.5 }, { atSeconds: 22.5, untilSeconds: 27.5 },
        { atSeconds: 32.5, untilSeconds: 37.5 }, { atSeconds: 42.5, untilSeconds: 47.5 }, { atSeconds: 52.5, untilSeconds: 57.5 },
      ],
    }])
  })

  it('lists a thumbnail that answers for several instants once, with the instants it answers for', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = clipWith([0, 30])
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 4 })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain(`${onOneSheet(2)}. Their times, by row:\nrow 1: 7.5 s to 22.5 s (unchanged), 37.5 s to 52.5 s (unchanged)\n</content>`)
    expect(thumbnailsFed(subprocess)).toEqual([2])
  })

  it('takes up to 64 frames, and no more than fit on the images the deployment accepts in one message', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    for (const frames of [0, 65]) {
      const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('frames must be an integer between 1 and 64')
      expect(text(result)).not.toContain('deployment')
    }
    expect(subprocess.spawns).toHaveLength(0)
    const most = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 64 })
    expect(most.isError).toBe(false)
    expect(text(most)).toContain(`${onSheets(64, 4)}. Their times, by sheet and row:`)
    expect(thumbnailsFed(subprocess)).toEqual([16, 16, 16, 16])
    // A read by frames keeps its own bound.
    const byFrames = await readVideo(ctx, { file_path: 'clip.mp4', frames: 21 })
    expect(text(byFrames)).toContain('frames must be an integer between 1 and 20')

    const few = await setup({ storeConfig: { maxImagesPerMessage: 2 } })
    const over = await readVideo(few.ctx, { file_path: 'clip.mp4', overview: true, frames: 33 })
    expect(over.isError).toBe(true)
    expect(text(over)).toContain('frames must be an integer between 1 and 32 (what fits on the images this deployment accepts in one message)')
    const fitting = await readVideo(few.ctx, { file_path: 'clip.mp4', overview: true, frames: 32 })
    expect(fitting.isError).toBe(false)
    expect(fitting.content.filter(block => block.type === 'image')).toHaveLength(2)
  })

  it('takes the width as that of a sheet, within the bounds of any width', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    for (const width of [159, 1921]) {
      const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, width })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('width must be an integer between 160 and 1920')
    }
    // The widest sheet: four thumbnails of 472 and the gaps are 1908 pixels, and the 640 of the picture allow them.
    const wide = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2, width: 1920 })
    expect(wide.isError).toBe(false)
    expectCut(filtersOf(subprocess), [472, 266], [472, 288])
  })

  it('cuts every thumbnail to one size, wide enough for the longest of their times though the sheet is then wider than asked', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    // Times of three and of four characters above pictures of 35 pixels, a thumbnail's share of 160: the band of the
    // longest is 48 wide, and so is every thumbnail. The sheet is 212 pixels wide, not 160.
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, start: 0, end: 20, frames: 4, width: 160 })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('row 1: 2.5 s, 7.5 s, 12.5 s, 17.5 s\n')
    const filters = filtersOf(subprocess)
    expect(filters).toHaveLength(4)
    expectCut(filters, [35, 20], [48, 40])
  })

  it('gives the thumbnails of a very wide picture two rows of it, where its shape leaves them none', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    const banner = JSON.stringify({
      streams: [{ codec_name: 'h264', codec_type: 'video', width: 1920, height: 40, avg_frame_rate: '25/1', duration: '60.000000' }],
      format: { start_time: '0.000000', duration: '60.000000' },
    })
    subprocess.handler = clipWith(Array.from({ length: 60 }, (_, second) => second), 0, banner)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2, width: 160 })
    expect(result.isError).toBe(false)
    // A height of 0 is one ffmpeg reads as the height of the picture it was handed, which no canvas was made for.
    expectCut(filtersOf(subprocess), [32, 2], [32, 24])
  })

  it('never makes a thumbnail wider than the picture of the video', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    const small = JSON.stringify({
      streams: [{ codec_name: 'h264', codec_type: 'video', width: 200, height: 100, avg_frame_rate: '25/1', duration: '60.000000' }],
      format: { start_time: '0.000000', duration: '60.000000' },
    })
    subprocess.handler = clipWith(Array.from({ length: 60 }, (_, second) => second), 0, small)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2 })
    expect(result.isError).toBe(false)
    expectCut(filtersOf(subprocess), [200, 100], [200, 120])
  })

  it('leaves out a frame the decoder gives no picture for, and refuses when none gives one', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    let grabbed = 0
    subprocess.handler = grabs(() => ({ stdout: (grabbed++ === 1) ? [] : [JPEG_16X16] }))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 4 })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain(`${onOneSheet(3)}. Their times, by row:\nrow 1: 7.5 s, 37.5 s, 52.5 s\n</content>`)
    expect(thumbnailsFed(subprocess)).toEqual([3])

    subprocess.spawns = []
    subprocess.handler = grabs({ stdout: [] })
    const none = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 4 })
    expect(none.isError).toBe(true)
    expect(text(none)).toContain(`cannot read "${path}" as a video: no frame could be decoded between 0 s and 60 s`)
    expect(subprocess.spawns.filter(isTiling)).toHaveLength(0)
  })

  it('refuses a video that lists no frame at all', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = clipWith([])
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(`cannot read "${path}" as a video: no frame could be decoded between 0 s and 60 s`)
    expect(subprocess.spawns.filter(spec => isGrab(spec) || isTiling(spec))).toHaveLength(0)
  })
})

describe('the limits of an overview, which are those of its sheets', () => {
  it('stops a sheet that outgrows the image byte limit and keeps none of it', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup({ storeConfig: { maxImageBytes: 1000 } })
    subprocess.handler = tiles({ stdout: [Buffer.alloc(600), Buffer.alloc(600), Buffer.alloc(600)] })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(
      `cannot read "${path}" as a video: a sheet of its thumbnails is larger than the 1000 bytes this deployment accepts for one image; ask for a smaller width`,
    )
    expect(subprocess.terminated).toBe(1)
    expect(result.content.every(block => block.type === 'text')).toBe(true)
  })

  it('refuses sheets that together outgrow the image bytes of one message', async () => {
    const path = await clip()
    const limit = JPEG_16X16.length + 1
    const { ctx, subprocess } = await setup({ storeConfig: { maxMessageImageBytes: limit } })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 17 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(
      `cannot read "${path}" as a video: its sheets exceed the ${limit} bytes of images this deployment accepts in one message; ask for fewer frames or a smaller width`,
    )
    expect(subprocess.spawns.filter(isTiling)).toHaveLength(2)

    // The thumbnails count for nothing: sixteen of them weigh many times the limit, and their one sheet fits.
    const fitting = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 16 })
    expect(fitting.isError).toBe(false)
  })

  it('narrows the thumbnails by as much as it takes for the fullest sheet to have no more pixels than an image may', async () => {
    await clip()
    const { ctx, subprocess } = await setup({ storeConfig: { maxImagePixels: 300_000 } })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 20 })
    expect(result.isError).toBe(false)
    const times = [...text(result).matchAll(/([\d.]+) s/g)].map(match => match[1] as string).slice(-20)
    const cut = fitThumbnails(times, PROBED, 1280, { maxPixels: 300_000, maxSide: 65500 })
    expect(cut.picture.width).toBeLessThan(312)
    // Both sheets hold thumbnails of that one size, though the second would fit wider ones.
    const filters = filtersOf(subprocess)
    expect(filters).toHaveLength(20)
    expectCut(filters, [cut.picture.width, cut.picture.height], [cut.canvas.width, cut.canvas.height])
  })

  it('surfaces what the attachment store says about a sheet it rejects', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = tiles({ stdout: ['these bytes are not a JPEG'] })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('Unsupported or malformed image data.')
  })
})

/** The 16x16 JPEG with its colour said to be at full size, as a picture stored 4:4:4 is encoded when nothing fixes its format. */
const JPEG_FULL_COLOUR = (() => {
  const copy = Buffer.from(JPEG_16X16)
  // The sampling of the first component is the twelfth byte of the frame header, marker included.
  copy[copy.indexOf(Buffer.from([0xFF, 0xC0])) + 11] = 0x11
  return copy
})()

describe('a sheet that cannot be put together', () => {
  it('refuses thumbnails that did not come out alike, before ffmpeg makes a sheet that leaves some out', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    // From the third thumbnail on the picture has its colour at full size: handed these, ffmpeg starts the sheet over
    // at the third and exits with 0.
    let grabbed = 0
    subprocess.handler = grabs(() => ({ stdout: [grabbed++ < 2 ? JPEG_16X16 : JPEG_FULL_COLOUR] }))
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 4 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(
      `cannot read "${path}" as a video: its thumbnails did not come out as pictures of one size and pixel format `
      + '(16x16 px, sampled 2x2 1x1 1x1; 16x16 px, sampled 1x1 1x1 1x1), so no sheet was made of them; read the range without overview',
    )
    expect(result.content.every(block => block.type === 'text')).toBe(true)
    expect(subprocess.spawns.filter(isGrab)).toHaveLength(4)
    expect(subprocess.spawns.filter(isTiling)).toEqual([])
  })

  it('reports what ffmpeg said, when it said anything, and a sheet that came out empty', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = tiles({ exitCode: 1, stderr: '[mjpeg @ 0x1f] No JPEG data found in image\nError submitting packet to decoder\n' })
    const refused = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2 })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toContain(unsheeted(path, ' ([mjpeg @ 0x1f] No JPEG data found in image)'))

    for (const run of [{ exitCode: null }, { stdout: [] }]) {
      subprocess.handler = tiles(run)
      const silent = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2 })
      expect(silent.isError).toBe(true)
      expect(text(silent)).toContain(unsheeted(path))
      expect(text(silent)).not.toContain('(')
    }
  })

  it('reports how the program ended, not the write it broke, when it ends before reading its thumbnails', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = tiles({ breaksInput: new Error('write EPIPE'), exitCode: 1, stderr: 'Cannot allocate memory\n' })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(unsheeted(path, ' (Cannot allocate memory)'))
    expect(text(result)).not.toContain('EPIPE')
    expect(subprocess.fed).toEqual([])
  })

  it('takes a sheet whose thumbnails were all read, though word of that comes after the program has ended', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    // A host that runs the program elsewhere answers for the exit and for the end of the write separately.
    subprocess.handler = tiles({ confirmsInputLate: true, stdout: [JPEG_16X16] })
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2 })
    expect(result.isError).toBe(false)
    expect(result.content.map(block => block.type)).toEqual(['text', 'image'])
    expect(subprocess.fed).toEqual([Buffer.concat([JPEG_16X16, JPEG_16X16])])
  })

  it('refuses a sheet made from part of its thumbnails, whatever the exit code says', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    // The pipe failed under a program that went on to write a sheet of what it had read.
    subprocess.handler = tiles({ breaksInput: new Error('write EPIPE'), stdout: [JPEG_16X16] })
    const broken = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2 })
    expect(broken.isError).toBe(true)
    expect(text(broken)).toContain(unsheeted(path))
    // The program ended, well by its own account, while its thumbnails were still waiting to be written.
    subprocess.handler = tiles({ stallsInput: true, stdout: [JPEG_16X16], stderr: '[mjpeg @ 0x2a] overread 4\n' })
    const unread = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2 })
    expect(unread.isError).toBe(true)
    expect(text(unread)).toContain(unsheeted(path, ' ([mjpeg @ 0x2a] overread 4)'))
    expect(broken.content.concat(unread.content).every(block => block.type === 'text')).toBe(true)
  })

  it('stops a program it is given no standard input to write to, and refuses the sheet', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup()
    subprocess.dropsStdin = true
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2 })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(unsheeted(path))
    // A program that waits for input nobody can write would never end.
    expect(subprocess.terminated).toBe(1)
  })

  it('reports a program that cannot be started for the sheet, and a call cancelled while it runs', async () => {
    await clip()
    const { ctx, subprocess } = await setup()
    subprocess.handler = tiles({ throws: new Error('spawn EACCES') })
    const unstarted = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 2 })
    expect(unstarted.isError).toBe(true)
    expect(text(unstarted)).toContain('read_video could not run ffmpeg')

    const controller = new AbortController()
    subprocess.spawns = []
    subprocess.handler = tiles(spec => ({ ...defaultRun(spec), beforeExit: () => { controller.abort() }, exitCode: null }))
    const cancelled = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, frames: 17 }, agentOn('vision-model'), controller.signal)
    expect(cancelled.isError).toBe(true)
    expect(text(cancelled)).toContain(ABORTED)
    // Nothing was started after the cancelled sheet: the seventeenth thumbnail was never put on one.
    expect(subprocess.spawns.filter(isTiling)).toHaveLength(1)
    expect(isTiling(subprocess.spawns.at(-1)!)).toBe(true)
  })
})

describe('an overview where the deployment transcribes', () => {
  it('lists the thumbnails and what is said in the range in one list, and hands a program both', async () => {
    const path = await clip()
    const { ctx, subprocess } = await setup({ toolFs: SPEECH })
    subprocess.handler = film()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const result = await readVideo(ctx, { file_path: 'clip.mp4', overview: true, start: 0, end: 16, frames: 4 })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe([
      `<path>${path}</path>`,
      '<type>video</type>',
      '<content>',
      'h264 video, 640x360 px, 25 fps, 60 s, with an audio track',
      NO_CHANGE,
      `${onOneSheet(4)}. Below, by time: the thumbnails, each by its row and column, and what is said from 0 s to 16 s, each line in brackets at the second it starts:`,
      '[0.3] Buenos días a todos.',
      'row 1, column 1: 2 s',
      '[5] Empezamos con el informe.',
      'row 1, column 2: 6 s',
      'row 1, column 3: 10 s',
      'row 1, column 4: 14 s',
      '</content>',
    ].join('\n'))
    expect(result.content.map(block => block.type)).toEqual(['text', 'image'])
    // The sound is read once the sheet is stored.
    expect(subprocess.spawns.findLastIndex(isTiling)).toBeLessThan(subprocess.spawns.findIndex(spec => spec.argv.includes('s16le')))
    expect(warn).not.toHaveBeenCalled()
  })
})

describe('how read_video offers the overview', () => {
  it('says what an overview is for and what it costs, and declares its argument', async () => {
    const { ctx } = await setup()
    const tool = ctx.tools.get('read_video')
    expect(tool?.description).toContain(
      'each read says which. With overview, up to 16 frames share one image as thumbnails: enough to find where something happens before reading that range closely. '
      + 'Audio is not included. Start with the whole video, then narrow the range to look closer.',
    )
    const schema = ctx.tools.schemas().find(candidate => candidate.name === 'read_video')
    const { properties } = schema?.parameters as { properties: Record<string, { type: string; description: string }> }
    expect(Object.keys(properties)).toEqual(['file_path', 'start', 'end', 'frames', 'width', 'overview'])
    expect(properties.overview).toEqual({
      type: 'boolean',
      description: 'Whether to return the frames as thumbnails on sheets of up to 16, one image a sheet, instead of one image each. Defaults to false.',
    })
    expect(properties.frames?.description).toBe(
      'How many frames to return, 1 to 20. Defaults to 8. With overview, 1 to 64, and 16 by default; '
      + 'a large overview of heavy video may not finish in time, so ask for fewer then.',
    )
    expect(properties.width?.description).toContain(
      'With overview, the width of a whole sheet of four thumbnails across, 1280 by default; '
      + 'a sheet is wider than asked only where its thumbnails would be narrower than their times.',
    )
  })
})
