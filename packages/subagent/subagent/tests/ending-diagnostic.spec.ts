/** The diagnostic text derived from a local child's recorded turn ending. */

import { describe, expect, it } from 'vitest'
import type { TurnEndReason } from '@neo/session'
import { ENDING_DIAGNOSTIC_MAX_CHARS, endingDiagnostic } from '../src/ending-diagnostic.ts'

/** The fixed text before a failure message whose code is `UNKNOWN`. */
const UNKNOWN_FACTS = 'Subagent failure (code: UNKNOWN): '

function failed(message: string): TurnEndReason {
  return { kind: 'error', error: { message, code: 'UNKNOWN' } }
}

describe('endingDiagnostic', () => {
  it('names the code, HTTP status, and message of the failure that ended the turn', () => {
    expect(endingDiagnostic({
      kind: 'error',
      error: { message: 'too many requests', code: 'RATE_LIMIT', status: 429 },
    })).toBe('Subagent failure (code: RATE_LIMIT; HTTP status: 429): too many requests')
  })

  it('omits the HTTP status a failure did not record', () => {
    expect(endingDiagnostic(failed('disk full'))).toBe('Subagent failure (code: UNKNOWN): disk full')
  })

  it('renders a multi-line failure message on one line', () => {
    expect(endingDiagnostic(failed('  400 {\n\t"error": "context window exceeded"\r\n}\n')))
      .toBe('Subagent failure (code: UNKNOWN): 400 { "error": "context window exceeded" }')
  })

  it('replaces control characters in the failure code and message with spaces', () => {
    expect(endingDiagnostic({
      kind: 'error',
      error: { message: 'bad\u0000gateway \u001B[31mred\u001B[0m\u0085end\u007F', code: 'UP\nSTREAM' },
    })).toBe('Subagent failure (code: UP STREAM): bad gateway [31mred [0m end')
  })

  it('names only the code when the failure message is blank', () => {
    expect(endingDiagnostic(failed(''))).toBe('Subagent failure (code: UNKNOWN)')
    expect(endingDiagnostic(failed(' \n\t'))).toBe('Subagent failure (code: UNKNOWN)')
  })

  it('keeps a diagnostic of exactly the limit and cuts one character more', () => {
    const exact = 'x'.repeat(ENDING_DIAGNOSTIC_MAX_CHARS - UNKNOWN_FACTS.length)
    expect(endingDiagnostic(failed(exact))).toBe(`${UNKNOWN_FACTS}${exact}`)

    const cut = endingDiagnostic(failed(`${exact}y`))
    expect(cut).toHaveLength(ENDING_DIAGNOSTIC_MAX_CHARS)
    expect(cut).toBe(`${UNKNOWN_FACTS}${exact.slice(1)}…`)
  })

  it('bounds one oversized failure message to the limit', () => {
    const cut = endingDiagnostic(failed('z'.repeat(ENDING_DIAGNOSTIC_MAX_CHARS * 20)))
    expect(cut).toHaveLength(ENDING_DIAGNOSTIC_MAX_CHARS)
    expect(cut?.startsWith(`${UNKNOWN_FACTS}zzz`)).toBe(true)
    expect(cut?.endsWith('z…')).toBe(true)
  })

  it('does not leave half of a surrogate pair at the cut', () => {
    // The pair's first half is the last character the limit would keep.
    const head = 'x'.repeat(ENDING_DIAGNOSTIC_MAX_CHARS - UNKNOWN_FACTS.length - 2)
    const cut = endingDiagnostic(failed(`${head}😀 tail`))
    expect(cut).toBe(`${UNKNOWN_FACTS}${head}…`)
    expect(cut).toHaveLength(ENDING_DIAGNOSTIC_MAX_CHARS - 1)

    // A pair that ends exactly at the cut is kept whole.
    const whole = endingDiagnostic(failed(`${head.slice(1)}😀 tail`))
    expect(whole).toBe(`${UNKNOWN_FACTS}${head.slice(1)}😀…`)
    expect(whole).toHaveLength(ENDING_DIAGNOSTIC_MAX_CHARS)
  })

  it('says when the user stopped the turn', () => {
    expect(endingDiagnostic({ kind: 'aborted', reason: { kind: 'user' } })).toBe('The user stopped this subagent.')
  })

  it.each([
    { kind: 'parent' },
    { kind: 'hook', reason: 'policy stop' },
    { kind: 'disposed' },
    { kind: 'legacy' },
  ] as const)('adds nothing to a turn stopped by cause $kind', (reason) => {
    expect(endingDiagnostic({ kind: 'aborted', reason })).toBeUndefined()
  })

  it.each([
    { kind: 'completed' },
    { kind: 'max-tokens' },
    { kind: 'blocked' },
    { kind: 'interrupted' },
  ] as const)('adds nothing to a $kind ending', (ending) => {
    expect(endingDiagnostic(ending)).toBeUndefined()
  })

  it('adds nothing when no turn accounts for the work', () => {
    expect(endingDiagnostic(undefined)).toBeUndefined()
  })
})
