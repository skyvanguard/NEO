/**
 * How `read_video` places frames by the changes of picture: reading the cuts
 * ffmpeg's scene filter prints, holding them within a bound, how long a range
 * of a given video is searched, and the instants that give every shot a frame.
 */

import { describe, expect, it } from 'vitest'
import { frameTimes } from '../src/video-frames.ts'
import {
  createCutList, createSceneReader, CUT_LIST_MAX, cutSearchLimit, shotTimes, strongestCuts,
} from '../src/video-shots.ts'
import type { SceneCut } from '../src/video-shots.ts'

/** Cuts from pairs of time and score. */
function cutsOf(...pairs: [number, number][]): SceneCut[] {
  return pairs.map(([atSeconds, score]) => ({ atSeconds, score }))
}

/** Cuts of one strength at the given times. */
function cutsAtTimes(...times: number[]): SceneCut[] {
  return times.map(atSeconds => ({ atSeconds, score: 0.6 }))
}

/** A 69.1-second clip of fifteen shots lasting from 0.6 to 12 seconds. */
const UNEVEN = cutsAtTimes(6, 7, 16, 16.8, 20.8, 32.8, 34.3, 37.3, 44.3, 44.9, 49.9, 51.9, 61.9, 63.1)

/** How many of the clip's fifteen shots have a frame among `instants`. */
function shotsSeen(instants: readonly number[]): number {
  const edges = [0, ...UNEVEN.map(cut => cut.atSeconds), 69.1]
  return edges.slice(0, -1).filter((begin, index) => instants.some(at => at >= begin && at < (edges[index + 1] as number))).length
}

describe('createCutList', () => {
  /** What a list over a range holds once it was fed the changes, and how many cuts it counted. */
  const listed = (range: [number, number], ...pairs: [number, number][]) => {
    const list = createCutList(...range)
    for (const cut of cutsOf(...pairs)) list.add(cut)
    return { cuts: list.cuts(), count: list.count() }
  }
  const held = (...pairs: [number, number][]) => listed([0, 10_000], ...pairs).cuts

  it('counts the changes that follow one within half a second as that cut, at its time and with the score of the strongest', () => {
    // A flash: three changes in 0.6 s. The second belongs to the first, and the third is half a second past it.
    expect(held([10, 0.9], [10.3, 0.5], [10.6, 0.8])).toEqual(cutsOf([10, 0.9], [10.6, 0.8]))
    expect(held([20, 0.5], [20.3, 0.8])).toEqual(cutsOf([20, 0.8]))
    expect(held([30, 0.5], [30.3, 0.5])).toEqual(cutsOf([30, 0.5]))
    expect(held([40, 0.5], [40.5, 0.4])).toEqual(cutsOf([40, 0.5], [40.5, 0.4]))
    expect(listed([0, 100], [20, 0.5], [20.3, 0.8], [20.4, 0.6])).toEqual({ cuts: cutsOf([20, 0.8]), count: 1 })
  })

  it('makes one cut of each half second of a run of changes, not one of the whole run', () => {
    // Each change is stronger than the one before and 0.4 s after it.
    expect(listed([0, 100], [10, 0.1], [10.4, 0.2], [10.8, 0.3], [11.2, 0.4], [11.6, 0.5]))
      .toEqual({ cuts: cutsOf([10, 0.2], [10.8, 0.4], [11.6, 0.5]), count: 3 })
    // A change on every frame for two seconds.
    const run = Array.from({ length: 50 }, (_, frame): [number, number] => [30 + frame / 25, 0.3])
    expect(listed([0, 100], ...run).cuts.map(cut => Math.round(cut.atSeconds * 100) / 100)).toEqual([30, 30.52, 31.04, 31.56])
  })

  it('takes no change closer than half a second to either end of the range, and lets none stand in the way of the next', () => {
    expect(listed([10, 20], [5, 0.9], [10.2, 0.9], [10.5, 0.5], [15, 0.5], [19.5, 0.5], [19.8, 0.9], [25, 0.9]))
      .toEqual({ cuts: cutsOf([10.5, 0.5], [15, 0.5], [19.5, 0.5]), count: 3 })
    // The strong change at the very start is no cut, so the one 0.4 s after it is not merged into it.
    expect(listed([10, 20], [10.2, 0.9], [10.6, 0.3])).toEqual({ cuts: cutsOf([10.6, 0.3]), count: 1 })
  })

  it('drops the weakest cut once it holds its bound, and goes on counting', () => {
    const list = createCutList(-1, 10_000)
    for (let index = 0; index < CUT_LIST_MAX; index += 1) list.add({ atSeconds: index, score: index === 100 ? 0.2 : 0.5 })
    expect(list.cuts()).toHaveLength(CUT_LIST_MAX)
    // One more, stronger than the weakest held: the weakest goes.
    list.add({ atSeconds: 1000, score: 0.3 })
    expect(list.cuts()).toHaveLength(CUT_LIST_MAX)
    expect(list.cuts().some(cut => cut.atSeconds === 100)).toBe(false)
    expect(list.cuts().at(-1)).toEqual({ atSeconds: 1000, score: 0.3 })
    // One weaker than everything held does not stay.
    list.add({ atSeconds: 2000, score: 0.1 })
    expect(list.cuts()).toHaveLength(CUT_LIST_MAX)
    expect(list.cuts().at(-1)).toEqual({ atSeconds: 1000, score: 0.3 })
    expect(list.count()).toBe(CUT_LIST_MAX + 2)
    // A stronger change right after the one that did not stay brings that cut back, in place of the weakest held.
    list.add({ atSeconds: 2000.2, score: 0.9 })
    expect(list.cuts()).toHaveLength(CUT_LIST_MAX)
    expect(list.cuts().at(-1)).toEqual({ atSeconds: 2000, score: 0.9 })
    expect(list.cuts().some(cut => cut.atSeconds === 1000)).toBe(false)
    expect(list.count()).toBe(CUT_LIST_MAX + 2)
  })

  it('drops the later of two cuts that are equally weak, so that a list of equals keeps the first ones', () => {
    // A cut every second for ten minutes, all of one strength.
    const equals = Array.from({ length: 600 }, (_, index): [number, number] => [index + 1, 1])
    const { cuts, count } = listed([0, 700], ...equals)
    expect(count).toBe(600)
    expect(cuts.map(cut => cut.atSeconds)).toEqual(Array.from({ length: CUT_LIST_MAX }, (_, index) => index + 1))
    // And that is the order `strongestCuts` ranks equals in.
    expect(strongestCuts(cutsOf(...equals), CUT_LIST_MAX)).toEqual(cuts)
  })

  it('returns the cuts in order of time, whatever order they came in', () => {
    expect(held([30, 0.5], [10, 0.6], [20, 0.7])).toEqual(cutsOf([10, 0.6], [20, 0.7], [30, 0.5]))
    expect(listed([0, 100])).toEqual({ cuts: [], count: 0 })
  })
})

describe('createSceneReader', () => {
  const read = (startSeconds: number, chunks: string[]) => {
    const cuts: SceneCut[] = []
    const reader = createSceneReader(startSeconds, cut => void cuts.push(cut))
    for (const chunk of chunks) reader.push(Buffer.from(chunk))
    reader.end()
    return cuts
  }

  it('reads each cut from its two lines, split across chunks, and counts from where the search began', () => {
    expect(read(5, [
      'frame:0    pts:15360   pts_time:1\nlavfi.scene_sc',
      'ore=0.588586\nframe:1    pts:181248  pts_ti',
      'me:11.8\r\nlavfi.scene_score=0.720522\r\nframe:2    pts:30720   pts_time:2.0004\nlavfi.scene_score=1',
    ])).toEqual(cutsOf([6, 0.588586], [16.8, 0.720522], [7, 1]))
  })

  it('skips a score that has no usable time ahead of it', () => {
    expect(read(0, [
      'lavfi.scene_score=0.9\n',
      'frame:0    pts:1   pts_time:N/A\nlavfi.scene_score=0.8\n',
      'frame:1    pts:1   pts_time:-3\nlavfi.scene_score=0.7\n',
      'frame:2    pts:1   pts_time:4\nlavfi.scene_score=nan\n',
      // A time answers for one score only.
      'frame:3    pts:1   pts_time:5\nlavfi.scene_score=0.6\nlavfi.scene_score=0.5\n',
    ])).toEqual(cutsOf([5, 0.6]))
  })

  it('reads past lines that are neither, and past a line too long to be one', () => {
    expect(read(0, [
      '[Parsed_metadata_2 @ 0x55] something else\n\n',
      `frame:0    pts:1   pts_time:1${' '.repeat(120)}\nlavfi.scene_score=0.9\n`,
      'frame:1    pts:1   pts_time:2\nlavfi.scene_score=0.4\n',
    ])).toEqual(cutsOf([2, 0.4]))
  })
})

describe('cutSearchLimit', () => {
  it('gives the whole budget to 1280x720 at 30 frames a second, and to a video that states no rate', () => {
    expect(cutSearchLimit({ width: 1280, height: 720, frameRate: 30 }, 300)).toBe(300)
    expect(cutSearchLimit({ width: 1280, height: 720 }, 300)).toBe(300)
    expect(cutSearchLimit({ width: 1280, height: 720, frameRate: 30 }, 0)).toBe(0)
  })

  it('gives a larger or faster video less, and a smaller or slower one more', () => {
    expect(cutSearchLimit({ width: 1920, height: 1080, frameRate: 30 }, 300)).toBe(133.333)
    expect(cutSearchLimit({ width: 1280, height: 720, frameRate: 60 }, 300)).toBe(150)
    expect(cutSearchLimit({ width: 3840, height: 2160, frameRate: 60 }, 300)).toBe(16.666)
    expect(cutSearchLimit({ width: 640, height: 360, frameRate: 25 }, 300)).toBe(1440)
    // A phone records sideways: the same pixels count the same.
    expect(cutSearchLimit({ width: 720, height: 1280, frameRate: 30 }, 300)).toBe(300)
  })

  it('counts a small picture as an eighth of 1280x720 at the least', () => {
    expect(cutSearchLimit({ width: 320, height: 180, frameRate: 30 }, 300)).toBe(2400)
    expect(cutSearchLimit({ width: 96, height: 54, frameRate: 30 }, 300)).toBe(2400)
  })
})

describe('strongestCuts', () => {
  const cuts = cutsOf([1, 0.3], [2, 0.9], [3, 0.5], [4, 0.9], [5, 0.2])

  it('keeps every cut when there are no more than asked for', () => {
    expect(strongestCuts(cuts, 5)).toEqual(cuts)
    expect(strongestCuts(cuts, 8)).toEqual(cuts)
  })

  it('keeps the strongest in order of time, the earlier of two equals first', () => {
    expect(strongestCuts(cuts, 3).map(cut => cut.atSeconds)).toEqual([2, 3, 4])
    expect(strongestCuts(cuts, 1).map(cut => cut.atSeconds)).toEqual([2])
    expect(strongestCuts(cuts, 0)).toEqual([])
  })
})

describe('shotTimes', () => {
  it('samples a range without cuts exactly as frameTimes does', () => {
    expect(shotTimes([], 0, 60, 4)).toEqual(frameTimes(0, 60, 4))
    expect(shotTimes([], 10, 20, 5)).toEqual(frameTimes(10, 20, 5))
    expect(shotTimes([], 12.5, 12.5, 8)).toEqual([12.5])
    expect(shotTimes([], 0, 0.002, 8)).toEqual(frameTimes(0, 0.002, 8))
  })

  it('gives every shot a frame at its middle, and the frame left over to the longest shot', () => {
    const instants = shotTimes(UNEVEN, 0, 69.1, 16)
    expect(instants).toEqual([3, 6.5, 11.5, 16.4, 18.8, 23.8, 29.8, 33.55, 35.8, 40.8, 44.6, 47.4, 50.9, 56.9, 62.5, 66.1])
    expect(shotsSeen(instants)).toBe(15)
    // Sixteen evenly spaced frames miss four of the fifteen shots, the short ones.
    expect(shotsSeen(frameTimes(0, 69.1, 16))).toBe(11)
  })

  it('hands the frames left over one by one to the shot whose frames are furthest apart', () => {
    // 10 s and 90 s: the three spare frames all go to the long shot.
    expect(shotTimes(cutsAtTimes(10), 0, 100, 5)).toEqual([5, 21.25, 43.75, 66.25, 88.75])
    // 60 s and 40 s: the first spare frame goes to the first shot, the second to the other.
    expect(shotTimes(cutsAtTimes(60), 0, 100, 4)).toEqual([15, 45, 70, 90])
    // Two shots of the same length: the earlier one takes the spare frame.
    expect(shotTimes(cutsAtTimes(50), 0, 100, 3)).toEqual([12.5, 37.5, 75])
  })

  it('follows the strongest cuts when there are more shots than frames', () => {
    const cuts = cutsOf([10, 0.3], [20, 0.9], [30, 0.4], [40, 0.8], [50, 0.2])
    // Three frames: the cuts at 20 s and 40 s stand, and the shots around the others are joined.
    expect(shotTimes(cuts, 0, 60, 3)).toEqual([10, 30, 50])
    expect(shotTimes(cuts, 0, 60, 1)).toEqual([30])
    // Eight frames over the uneven clip land in eight different shots; evenly spaced they land in seven.
    expect(shotsSeen(shotTimes(UNEVEN, 0, 69.1, 8))).toBe(8)
    expect(shotsSeen(frameTimes(0, 69.1, 8))).toBe(7)
  })

  it('drops instants that round to the same millisecond', () => {
    // Two cuts at the same instant leave a shot with no length between them: its one instant is the cut itself.
    expect(shotTimes(cutsAtTimes(5, 5), 0, 10, 3)).toEqual([2.5, 5, 7.5])
    expect(shotTimes(cutsAtTimes(5, 5), 0, 10, 4)).toEqual([1.25, 3.75, 5, 7.5])
    expect(shotTimes(cutsAtTimes(5), 4.9996, 5.0004, 2)).toEqual([5])
  })
})
