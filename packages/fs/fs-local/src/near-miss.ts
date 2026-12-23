/**
 * Diagnosis for a literal edit whose `old_string` is not in the file: the text the agent most
 * likely meant, quoted from the file so the next call can copy it instead of reading again.
 * Pure string work over LF-normalised content, bounded because it runs on a failure path.
 * @module @neo/fs-local/near-miss
 */

/** The `N: ` prefix `read` puts in front of every line it renders; captures the number. */
const READ_LINE_PREFIX = /^\s*(\d+): ?/

/** Line-by-window products past this size skip the diagnosis rather than stall the failure path. */
const NEAR_MISS_SCAN_BUDGET = 2_000_000

/** A quote of the file longer than this many lines is left out of the diagnosis. */
const QUOTE_MAX_LINES = 30

/** A quote of the file longer than this many characters is left out of the diagnosis. */
const QUOTE_MAX_CHARS = 2_000

/** A collapsed line shorter than this (`}`, `end`, `else`) recurs too often to locate a block. */
const ANCHOR_MIN_CHARS = 6

/** A line found in more places than this locates nothing. */
const ANCHOR_MAX_PLACES = 20

/** Share of a line that must agree, counted from both ends, for it to be the line the agent meant. */
const SIMILAR_LINE_MIN_SHARE = 0.6

/** Collapse runs of whitespace so indentation and spacing differences do not matter. */
function collapseWhitespace(text: string): string {
  return text.replaceAll(/\s+/g, ' ').trim()
}

/**
 * Drop the whitespace-only lines at both ends. An `old_string` that ends in a newline splits into
 * one more piece than it has lines, and that empty piece would widen every window by a line the
 * agent never asked for.
 */
function withoutBlankEdges(lines: readonly string[]): string[] {
  let start = 0
  let end = lines.length
  while (start < end && (lines[start] as string).trim() === '') start += 1
  while (end > start && (lines[end - 1] as string).trim() === '') end -= 1
  return lines.slice(start, end)
}

/** Append the file's own lines to a diagnosis when they are small enough to quote. */
function withQuote(diagnosis: string, lines: readonly string[], start: number, count: number): string {
  const quote = lines.slice(start, start + count).join('\n')
  return count > QUOTE_MAX_LINES || quote.length > QUOTE_MAX_CHARS ? diagnosis : `${diagnosis}:\n${quote}`
}

/**
 * Locate `old_string` by the lines it shares with the file. Each of its lines that is long enough
 * to be distinctive votes for the window it would belong to; a window wins when it has more votes
 * than any other and at least half of those lines agree on it. A tie is no answer: a line the
 * file repeats says nothing about which of its places was meant.
 * @param collapsed - the file's lines, whitespace collapsed.
 * @param wanted - the lines of `old_string`, whitespace collapsed.
 * @returns the zero-based line the window starts at, or undefined when the shared lines do not point at one place.
 */
function windowBySharedLines(collapsed: readonly string[], wanted: readonly string[]): number | undefined {
  const places = new Map<string, number[]>()
  for (const [index, line] of collapsed.entries()) {
    if (line.length < ANCHOR_MIN_CHARS) continue
    const known = places.get(line)
    if (known) known.push(index)
    else places.set(line, [index])
  }
  const votes = new Map<number, number>()
  let anchors = 0
  for (const [offset, line] of wanted.entries()) {
    if (line.length < ANCHOR_MIN_CHARS) continue
    anchors += 1
    const found = places.get(line) ?? []
    if (found.length > ANCHOR_MAX_PLACES) continue
    for (const index of found) {
      if (index >= offset) votes.set(index - offset, (votes.get(index - offset) ?? 0) + 1)
    }
  }
  let best: number | undefined
  let most = 0
  let tied = false
  for (const [start, count] of votes) {
    if (count > most) {
      best = start
      most = count
      tied = false
    } else if (count === most) {
      tied = true
    }
  }
  return !tied && most * 2 >= anchors ? best : undefined
}

/** Length of the longest shared prefix plus the longest shared suffix, never counting a character twice. */
function sharedEnds(a: string, b: string): number {
  const limit = Math.min(a.length, b.length)
  let prefix = 0
  while (prefix < limit && a[prefix] === b[prefix]) prefix += 1
  let suffix = 0
  while (suffix < limit - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1
  return prefix + suffix
}

/**
 * Locate `old_string` by the file line most like the longest of its lines that the file does not
 * have: the case where the shared lines point nowhere, typically one mistyped token in a
 * single-line edit. A line the file already has verbatim is not the one that failed to match.
 * @param collapsed - the file's lines, whitespace collapsed.
 * @param wanted - the lines of `old_string`, whitespace collapsed.
 * @returns the zero-based line the window around the most similar line starts at, or undefined when no line is similar enough.
 */
function windowBySimilarLine(collapsed: readonly string[], wanted: readonly string[]): number | undefined {
  const present = new Set(collapsed)
  let offset = -1
  for (const [index, line] of wanted.entries()) {
    const toBeat = offset < 0 ? ANCHOR_MIN_CHARS - 1 : (wanted[offset] as string).length
    if (!present.has(line) && line.length > toBeat) offset = index
  }
  if (offset < 0) return undefined
  const anchor = wanted[offset] as string
  let best: { index: number; share: number } | undefined
  for (const [index, line] of collapsed.entries()) {
    const share = sharedEnds(anchor, line) / Math.max(anchor.length, line.length)
    if (share >= SIMILAR_LINE_MIN_SHARE && (!best || share > best.share)) best = { index, share }
  }
  return best ? Math.max(0, best.index - offset) : undefined
}

/**
 * Explain why `old_string` was not found, in the order an agent most often gets it wrong: it copied
 * the `N: ` line-number prefixes from a `read` result, it got indentation or spacing wrong, or it
 * recalled the text inexactly. For the last two the file's own text is quoted, so the retry can copy
 * it. A `not found` with no diagnosis is the most common retry loop an autonomous agent falls into.
 * @param content - the file content, line endings normalised.
 * @param oldNorm - the requested `old_string`, line endings normalised.
 * @returns the diagnosis to append to the error, or undefined when nothing nearly matches.
 */
export function describeNearMiss(content: string, oldNorm: string): string | undefined {
  const requested = withoutBlankEdges(oldNorm.split('\n'))
  if (requested.length === 0) return undefined
  // A `read` result prefixes EVERY line with its number, and the numbers run
  // consecutively; one numeric key inside real content does not qualify.
  const numbers = requested.map(line => READ_LINE_PREFIX.exec(line)?.[1])
  const looksPrefixed = numbers.every((value, index) =>
    value !== undefined && (index === 0 || Number(value) === Number(numbers[index - 1]) + 1))
  if (looksPrefixed) {
    const withoutPrefixes = requested.map(line => line.replace(READ_LINE_PREFIX, '')).join('\n')
    if (content.includes(withoutPrefixes)) {
      return 'old_string carries the "N: " line-number prefixes that read adds; pass the text without them'
    }
  }
  const lines = content.split('\n')
  // Bounded: the diagnosis is a courtesy on the failure path, not a search
  // engine. A sliding window over a huge file with a long old_string would
  // cost seconds; past the budget the plain message is the honest answer.
  const wantedLines = requested.length
  if (lines.length * wantedLines > NEAR_MISS_SCAN_BUDGET) return undefined
  const collapsed = lines.map(collapseWhitespace)
  const wanted = requested.map(collapseWhitespace)
  const wantedText = collapseWhitespace(wanted.join(' '))
  for (let start = 0; start + wantedLines <= lines.length; start += 1) {
    // The wanted text opens on a line with something in it; a window that opens on a blank line
    // is the same text reported one line early.
    if (collapsed[start] === '') continue
    if (collapseWhitespace(collapsed.slice(start, start + wantedLines).join(' ')) === wantedText) {
      return withQuote(`a match that differs only in whitespace or indentation starts at line ${start + 1}; copy it exactly`, lines, start, wantedLines)
    }
  }
  const start = windowBySharedLines(collapsed, wanted) ?? windowBySimilarLine(collapsed, wanted)
  if (start === undefined) return undefined
  // Counted position by position inside the quoted window, short lines included, so the figure
  // describes the text the agent is about to copy.
  const matching = wanted.filter((line, offset) => collapsed[start + offset] === line).length
  const agreement = matching > 0 ? ` (${matching} of ${wantedLines} lines match)` : ''
  return withQuote(`the closest text starts at line ${start + 1}${agreement}; copy what the file has there`, lines, start, wantedLines)
}
