/**
 * Where `read_video` puts its frames once it knows where the picture changes:
 * the cuts ffmpeg's scene filter prints, the bounded list that holds them, how
 * long a range of a given video is searched, and the instants that give every
 * shot a frame. Everything here is a pure function over text that describes an
 * untrusted file; `video-programs.ts` runs the program.
 *
 * The number of frames is the caller's and never changes with the content:
 * cuts only move the instants. A range without cuts is sampled exactly as
 * `frameTimes` samples it.
 * @module @neo/tool-fs/src/video-shots
 */

import { createLineReader, frameTimes } from './video-frames.ts'
import type { LineReader, VideoFacts } from './video-frames.ts'

/** Longest line of the scene listing that is read; a real one is under 60 characters. */
const SCENE_LINE_MAX_CHARS = 96

/**
 * Changes of picture that follow one within this many seconds are the same cut, and a change this close to an end of
 * the range is no cut: no shot is shorter than this.
 */
export const CUT_MIN_GAP_SECONDS = 0.5

/** Most cuts held for one read. */
export const CUT_LIST_MAX = 512

/** Pixels of the picture the search budget is stated for: 1280x720. */
const BUDGET_PIXELS = 1280 * 720

/** Frames a second of the video the search budget is stated for. */
const BUDGET_FRAME_RATE = 30

/**
 * Fewest pixels a picture counts for in the budget. The time a frame takes to
 * search stops falling with its size: at a sixteenth of the budget's picture
 * it still took a fifth of the time, not a sixteenth.
 */
const BUDGET_MIN_PIXELS = BUDGET_PIXELS / 8

/** One abrupt change of picture. */
export interface SceneCut {
  /** When the new picture first shows, in seconds from the start of the video. */
  atSeconds: number
  /** How far the new picture is from the one before it, from 0 to 1, as ffmpeg's `scene` score states it. */
  score: number
}

/** Holds the cuts of one range within a fixed bound; built by {@link createCutList}. */
export interface CutList {
  /** Note one change of picture. Changes arrive in the order their pictures are shown. */
  add: (cut: SceneCut) => void
  /** The cuts held, in ascending order of time. */
  cuts: () => SceneCut[]
  /** How many cuts the range has shown so far, those no longer held included. */
  count: () => number
}

/**
 * Hold the cuts of one range. A change closer than {@link CUT_MIN_GAP_SECONDS}
 * to either end of the range is not taken, and does not stand in the way of
 * the next one. The changes that follow a cut within that gap are the same
 * cut: it keeps the time of the first and takes the score of the strongest,
 * so a run of changes, however long, gives one cut for each gap it lasts and
 * no two cuts are closer than the gap. Past {@link CUT_LIST_MAX} cuts the
 * weakest one held is dropped, the latest of those that are equally weak, so
 * memory does not grow with the video; the count goes on.
 * @param start - range start in seconds.
 * @param end - range end in seconds, at or after `start`.
 * @returns the list: feed it every change, then read what it holds.
 */
export function createCutList(start: number, end: number): CutList {
  const held: SceneCut[] = []
  let latest: SceneCut | undefined
  let count = 0
  return {
    add(cut: SceneCut): void {
      if (cut.atSeconds - start < CUT_MIN_GAP_SECONDS || end - cut.atSeconds < CUT_MIN_GAP_SECONDS) return
      const same = latest !== undefined && Math.abs(cut.atSeconds - latest.atSeconds) < CUT_MIN_GAP_SECONDS ? latest : undefined
      if (same === undefined) {
        latest = cut
        count += 1
      } else {
        if (cut.score <= same.score) return
        latest = { atSeconds: same.atSeconds, score: cut.score }
        // The cut it strengthens is no longer held when it was the weakest of a full list.
        const index = held.indexOf(same)
        if (index !== -1) held.splice(index, 1)
      }
      held.push(latest)
      if (held.length <= CUT_LIST_MAX) return
      // Of two cuts as weak as each other the later one goes, as `strongestCuts` ranks them.
      const weakest = held.reduce((lowest, candidate, index) => (candidate.score <= (held[lowest] as SceneCut).score ? index : lowest), 0)
      held.splice(weakest, 1)
    },
    cuts(): SceneCut[] {
      return [...held].sort((first, second) => first.atSeconds - second.atSeconds)
    },
    count(): number {
      return count
    },
  }
}

/**
 * Read cuts out of what ffmpeg's `metadata=print:key=lavfi.scene_score` writes
 * for the frames its `select` filter let through: a `frame:… pts_time:<t>`
 * line, then a `lavfi.scene_score=<score>` line. A score with no time ahead of
 * it, or with a time or a value that is no number, is skipped.
 * @param startSeconds - where the search began, in seconds from the start of the video; the times printed count
 *   from it.
 * @param onCut - receives each cut, its time rounded to the millisecond.
 * @returns the reader: push each stdout chunk, then end it once the program is done.
 */
export function createSceneReader(startSeconds: number, onCut: (cut: SceneCut) => void): LineReader {
  let shownAt: number | undefined
  return createLineReader(SCENE_LINE_MAX_CHARS, (line) => {
    const time = /^frame:.*\bpts_time:(\S+)/.exec(line)
    if (time !== null) {
      const at = Number(time[1])
      shownAt = Number.isFinite(at) && at >= 0 ? at : undefined
      return
    }
    const scored = /^lavfi\.scene_score=(\S+)/.exec(line)
    if (scored === null) return
    const score = Number(scored[1])
    if (shownAt !== undefined && Number.isFinite(score)) {
      onCut({ atSeconds: Math.round((startSeconds + shownAt) * 1000) / 1000, score })
    }
    shownAt = undefined
  })
}

/**
 * How long a range of a video is searched for cuts. The search decodes every
 * frame of the range, so its time follows the pixels and the frames it has to
 * go through: a deployment states its budget for 1280x720 at 30 frames a
 * second, and a larger or faster video gets proportionally less of it, a
 * smaller or slower one more.
 * @param video - the size of the picture and its frame rate; a video that states no rate counts as 30 frames a second.
 * @param budgetSeconds - the seconds of 1280x720 video at 30 frames a second the deployment allows.
 * @returns the longest range searched, in seconds, rounded down to the millisecond.
 */
export function cutSearchLimit(video: Pick<VideoFacts, 'width' | 'height' | 'frameRate'>, budgetSeconds: number): number {
  const pixels = Math.max(video.width * video.height, BUDGET_MIN_PIXELS)
  const frameRate = video.frameRate ?? BUDGET_FRAME_RATE
  return Math.floor(budgetSeconds * (BUDGET_PIXELS / pixels) * (BUDGET_FRAME_RATE / frameRate) * 1000) / 1000
}

/**
 * The strongest of a list of cuts. Between cuts of equal score the earlier one counts as stronger.
 * @param cuts - cuts in ascending order of time.
 * @param most - how many to keep at most; zero or more.
 * @returns the cuts kept, in ascending order of time.
 */
export function strongestCuts(cuts: readonly SceneCut[], most: number): SceneCut[] {
  if (cuts.length <= most) return [...cuts]
  const strongest = new Set([...cuts].sort((first, second) => second.score - first.score).slice(0, most))
  return cuts.filter(cut => strongest.has(cut))
}

/**
 * The instants to sample when the cuts of the range are known. Every shot,
 * the stretch between two cuts, gets one instant at its middle; the instants
 * left over go one by one to the shot whose instants are then furthest apart,
 * and the instants of a shot are the midpoints of its equal slices. With more
 * shots than instants the strongest cuts keep their shots and every other
 * shot is joined to the one before it. Without cuts the result is that of
 * `frameTimes`.
 * @param cuts - the cuts of the range as a {@link CutList} holds them: in ascending order of time and inside
 *   the range.
 * @param start - range start in seconds.
 * @param end - range end in seconds, at or after `start`.
 * @param count - how many frames were asked for.
 * @returns the distinct instants in ascending order, rounded to milliseconds.
 */
export function shotTimes(cuts: readonly SceneCut[], start: number, end: number, count: number): number[] {
  const kept = strongestCuts(cuts, count - 1)
  const edges = [start, ...kept.map(cut => cut.atSeconds), end]
  const shots = edges.slice(0, -1).map((begin, index) => ({ begin, end: edges[index + 1] as number }))
  const shares = shots.map(() => 1)
  const apart = (index: number): number => {
    const shot = shots[index] as { begin: number; end: number }
    return (shot.end - shot.begin) / (shares[index] as number)
  }
  for (let spare = count - shots.length; spare > 0; spare -= 1) {
    const widest = shots.reduce((most, _shot, index) => (apart(index) > apart(most) ? index : most), 0)
    shares[widest] = (shares[widest] as number) + 1
  }
  return [...new Set(shots.flatMap((shot, index) => frameTimes(shot.begin, shot.end, shares[index] as number)))]
}
