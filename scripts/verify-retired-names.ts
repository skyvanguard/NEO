/**
 * Keep the names the NEO rename retired out of the tracked tree.
 *
 * Every tracked path, and the content of every tracked UTF-8 file, is matched
 * against the retired spellings. An occurrence fails the gate unless
 * `retired-names-allowlist.ts` accounts for it: by a whole path, or by the
 * exact number of occurrences a file keeps. A file that is not valid UTF-8 is
 * binary to this gate, and only its path is checked. Untracked files are never
 * read.
 * @module scripts/verify-retired-names
 */

import { isUtf8 } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { RETIRED_NAME_ALLOWLIST } from './retired-names-allowlist.ts'
import type { RetiredNameAllowlist, RetiredNameCountAllowance } from './retired-names-allowlist.ts'

const ROOT = resolve(import.meta.dirname, '..')
const GATE_FILE = 'scripts/verify-retired-names.ts'
const ALLOWLIST_FILE = 'scripts/retired-names-allowlist.ts'
const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024
/** Characters of the line shown on each side of a reported match. */
const CONTEXT_RADIUS = 40

/**
 * The retired spellings, matched in paths and in content.
 *
 * The three-letter family is case-sensitive on purpose: `headSha`, `endsWith`
 * and `CardShell` cross a camelCase boundary and are not the name. It has no
 * guard on its left side either, because the name glued to a preceding letter
 * (`Skilldsh-tool`) or hidden behind a string escape (`\ndsh`) is still the
 * name; the few ordinary words that contain the letters are excused by
 * {@link ORDINARY_WORDS} instead.
 */
const RETIRED_NAME_PATTERNS: readonly RegExp[] = [
  // The upstream vendor, its product, and its npm scope, in any casing.
  /deepseek/gi,
  // Package prefix, command and environment prefix of the harness and of its web
  // client, in the three casings that were in use.
  /ds[hw]|Ds[hw]|DS[HW]/g,
  // CSS custom-property and data-attribute prefixes.
  /--ds-|data-ds-/g,
]

/**
 * Lower-case stems of ordinary words that contain a retired spelling by
 * coincidence. A match inside one of them, in any casing, is not an
 * occurrence. The list holds only words the tree uses: add a stem when a real
 * word trips the gate, never to excuse a name.
 */
const ORDINARY_WORDS: readonly string[] = ['handshak', 'spreadsheet', 'endswith']

/** One retired spelling found in a tracked file. */
interface Occurrence {
  /** 1-based line of the match in the file's content; 0 when the match is in the path. */
  line: number
  /** The matched spelling. */
  match: string
  /** The part of the line around the match. */
  context: string
}

/** Result of checking every tracked file against the allowlist. */
export interface RetiredNameReport {
  /** Tracked files whose path and content were checked. */
  checkedFiles: number
  /** Tracked files skipped because a path entry of the allowlist covers them. */
  exemptFiles: number
  /** Occurrences that the per-file counts of the allowlist account for. */
  allowedOccurrences: number
  /** One diagnostic per unaccounted occurrence, count mismatch, or stale allowlist entry. */
  failures: string[]
}

function isInsideOrdinaryWord(text: string, index: number, match: string): boolean {
  const spelling = match.toLowerCase()
  return ORDINARY_WORDS.some((word) => {
    const offset = word.indexOf(spelling)
    if (offset === -1 || offset > index) return false
    const start = index - offset
    return text.slice(start, start + word.length).toLowerCase() === word
  })
}

function retiredNameMatches(text: string): { index: number; match: string }[] {
  const matches: { index: number; match: string }[] = []
  for (const pattern of RETIRED_NAME_PATTERNS) {
    for (const hit of text.matchAll(pattern)) {
      if (!isInsideOrdinaryWord(text, hit.index, hit[0])) matches.push({ index: hit.index, match: hit[0] })
    }
  }
  return matches.toSorted((left, right) => left.index - right.index)
}

function contextAround(text: string, index: number, length: number): string {
  const before = text.slice(Math.max(0, index - CONTEXT_RADIUS), index)
  const after = text.slice(index + length, index + length + CONTEXT_RADIUS)
  const breakAfter = after.indexOf('\n')
  return [
    before.slice(before.lastIndexOf('\n') + 1),
    text.slice(index, index + length),
    breakAfter === -1 ? after : after.slice(0, breakAfter),
  ].join('').trim()
}

function contentOccurrences(text: string): Occurrence[] {
  const occurrences: Occurrence[] = []
  let line = 1
  let nextBreak = text.indexOf('\n')
  for (const { index, match } of retiredNameMatches(text)) {
    while (nextBreak !== -1 && nextBreak < index) {
      line++
      nextBreak = text.indexOf('\n', nextBreak + 1)
    }
    occurrences.push({ line, match, context: contextAround(text, index, match.length) })
  }
  return occurrences
}

/**
 * Read a tracked file as text.
 * @param root - absolute repository root.
 * @param file - repository-relative tracked path.
 * @returns the content, or undefined when the path holds no text of its own:
 *   a symbolic link, a submodule, a file deleted from the working tree, or
 *   bytes that are not valid UTF-8.
 */
function trackedText(root: string, file: string): string | undefined {
  const path = resolve(root, file)
  if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return undefined
  const bytes = readFileSync(path)
  return isUtf8(bytes) ? bytes.toString('utf8') : undefined
}

function fileOccurrences(root: string, file: string): Occurrence[] {
  const inPath = retiredNameMatches(file).map(({ match }): Occurrence => ({ line: 0, match, context: file }))
  const text = trackedText(root, file)
  return text === undefined ? inPath : [...inPath, ...contentOccurrences(text)]
}

function describeOccurrence(file: string, occurrence: Occurrence): string {
  const match = JSON.stringify(occurrence.match)
  return occurrence.line === 0
    ? `${file}: ${match} in the path`
    : `${file}:${occurrence.line}: ${match} in ${JSON.stringify(occurrence.context)}`
}

function trackedFiles(root: string): string[] {
  const listing = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: MAX_GIT_OUTPUT_BYTES })
  // An unmerged path is listed once per stage.
  return [...new Set(listing.split('\0').filter(file => file !== ''))]
}

function covers(allowedPath: string, file: string): boolean {
  return allowedPath.endsWith('/') ? file.startsWith(allowedPath) : file === allowedPath
}

function allowlistDefects(allowlist: RetiredNameAllowlist, tracked: ReadonlySet<string>): string[] {
  const defects: string[] = []
  const seen = new Set<string>()
  for (const { path, reason } of allowlist.paths) {
    if (reason.trim() === '') defects.push(`${ALLOWLIST_FILE}: path entry ${JSON.stringify(path)} has no reason.`)
  }
  for (const { file, reason } of allowlist.counts) {
    const entry = `${ALLOWLIST_FILE}: count entry ${JSON.stringify(file)}`
    if (reason.trim() === '') defects.push(`${entry} has no reason.`)
    if (seen.has(file)) defects.push(`${entry} is listed more than once; keep one.`)
    seen.add(file)
    const shadow = allowlist.paths.find(allowed => covers(allowed.path, file))
    if (shadow !== undefined) {
      defects.push(`${entry} is never checked: path entry ${JSON.stringify(shadow.path)} already exempts the file; delete one of the two.`)
    } else if (!tracked.has(file)) {
      defects.push(`${entry} names no tracked file; delete it.`)
    }
  }
  return defects
}

function countMismatch(expected: RetiredNameCountAllowance, occurrences: readonly Occurrence[]): string[] {
  const { file, count } = expected
  const found = occurrences.length
  const summary = `${file}: ${found} occurrence(s), the allowlist expects ${count}`
  if (found === 0) return [`${summary}: none is left; delete its entry from ${ALLOWLIST_FILE}.`]
  if (found < count) return [`${summary}: ${count - found} fewer; lower its count to ${found} in ${ALLOWLIST_FILE}.`]
  return [
    `${summary}: ${found - count} more. Rename the new one(s); raise the count in ${ALLOWLIST_FILE} only for an occurrence that must stay. Now in the file:`,
    ...occurrences.map(occurrence => `  ${describeOccurrence(file, occurrence)}`),
  ]
}

/**
 * Check every tracked file of a repository for retired names.
 * @param root - absolute root of a git working tree.
 * @param allowlist - the path exemptions and per-file counts to hold the tree to.
 * @returns the checked and exempt file counts, the occurrences the counts account for, and every failure.
 */
export function inspectRetiredNames(root: string, allowlist: RetiredNameAllowlist): RetiredNameReport {
  const files = trackedFiles(root)
  const counts = new Map(allowlist.counts.map(entry => [entry.file, entry]))
  const matchedPaths = new Set<string>()
  const failures = allowlistDefects(allowlist, new Set(files))
  let checkedFiles = 0
  let allowedOccurrences = 0

  for (const file of files) {
    const exemptions = allowlist.paths.filter(allowed => covers(allowed.path, file))
    if (exemptions.length > 0) {
      for (const { path } of exemptions) matchedPaths.add(path)
      continue
    }
    checkedFiles++
    const occurrences = fileOccurrences(root, file)
    const expected = counts.get(file)
    if (expected === undefined) failures.push(...occurrences.map(occurrence => describeOccurrence(file, occurrence)))
    else if (occurrences.length > 0 && occurrences.length === expected.count) allowedOccurrences += expected.count
    else failures.push(...countMismatch(expected, occurrences))
  }
  for (const { path } of allowlist.paths) {
    if (!matchedPaths.has(path)) failures.push(`${ALLOWLIST_FILE}: path entry ${JSON.stringify(path)} matches no tracked file; delete it.`)
  }

  return { checkedFiles, exemptFiles: files.length - checkedFiles, allowedOccurrences, failures }
}

/**
 * Render the text the gate prints for a report.
 * @param report - result of {@link inspectRetiredNames}.
 * @returns a one-line summary when the tree is clean, otherwise every failure followed by the remedies.
 */
export function renderRetiredNameReport(report: RetiredNameReport): string {
  if (report.failures.length === 0) {
    return `verify-retired-names: ${report.checkedFiles} tracked file(s) checked, ${report.exemptFiles} exempt by path; `
      + `${report.allowedOccurrences} allowlisted occurrence(s) match their counts.\n`
  }
  return [
    'verify-retired-names: a retired name is back, or the allowlist no longer matches the tree:',
    ...report.failures.map(failure => `  ${failure}`),
    'Rename each occurrence to its current name. Only an occurrence that must keep the old spelling (a compatibility',
    `read with its test, a third-party identifier, persisted data, provenance) gets an entry in ${ALLOWLIST_FILE},`,
    'with its exact count and a one-line reason. An ordinary word that merely contains the letters goes in',
    `ORDINARY_WORDS in ${GATE_FILE}.`,
    '',
  ].join('\n')
}

if (import.meta.main) {
  const report = inspectRetiredNames(ROOT, RETIRED_NAME_ALLOWLIST)
  if (report.failures.length > 0) {
    process.stderr.write(renderRetiredNameReport(report))
    process.exitCode = 1
  } else {
    process.stdout.write(renderRetiredNameReport(report))
  }
}
