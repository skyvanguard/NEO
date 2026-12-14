/**
 * The text that tells a delegating parent why a local child's accounting turn
 * ended, for the endings the stop reason alone does not explain.
 *
 * @module @neo/subagent/ending-diagnostic
 */

import type { TurnEndReason } from '@neo/session'

/**
 * Maximum characters of one {@link endingDiagnostic} text, including the mark
 * that ends a cut one. A provider or transport failure message has no length
 * limit of its own, and the parent pays for this text once per failed child.
 */
export const ENDING_DIAGNOSTIC_MAX_CHARS = 500

/** Ends a diagnostic whose failure message was cut. */
const CUT_MARK = '…'

/**
 * Keep the head of an over-long diagnostic.
 * @param text - the complete one-line diagnostic.
 * @returns `text`, or its head ending in {@link CUT_MARK} within
 *   {@link ENDING_DIAGNOSTIC_MAX_CHARS}; the cut never leaves half of a
 *   surrogate pair.
 */
function boundDiagnostic(text: string): string {
  if (text.length <= ENDING_DIAGNOSTIC_MAX_CHARS) return text
  const end = ENDING_DIAGNOSTIC_MAX_CHARS - CUT_MARK.length
  const last = text.charCodeAt(end - 1)
  const splitsSurrogatePair = last >= 0xD800 && last <= 0xDBFF
  return `${text.slice(0, splitsSurrogatePair ? end - 1 : end)}${CUT_MARK}`
}

/**
 * Put text a provider or transport authored on one line.
 * @param text - a failure code or message.
 * @returns `text` with each run of whitespace and control characters replaced
 *   by one space, and without leading or trailing space.
 */
function oneLine(text: string): string {
  return text.replace(/[\s\p{Cc}]+/gu, ' ').trim()
}

/**
 * Say why the accounting turn ended when the stop reason alone hides it: a
 * failure by its code, any HTTP status, and its message on one line, or a stop
 * the user requested. The message can quote a provider response, so it loses
 * its control characters and the whole text is limited to
 * {@link ENDING_DIAGNOSTIC_MAX_CHARS} characters.
 * @param ending - the accounting turn's recorded ending, if any.
 * @returns the diagnostic text, or `undefined` for every other ending.
 */
export function endingDiagnostic(ending: TurnEndReason | undefined): string | undefined {
  switch (ending?.kind) {
    case 'error': {
      const { code, status, message } = ending.error
      const facts = `Subagent failure (code: ${oneLine(code)}${status === undefined ? '' : `; HTTP status: ${status}`})`
      const detail = oneLine(message)
      return boundDiagnostic(detail.length === 0 ? facts : `${facts}: ${detail}`)
    }
    case 'aborted':
      return ending.reason.kind === 'user' ? 'The user stopped this subagent.' : undefined
    // The stop reason already names every other ending, including a variant a
    // backend merges into `TurnEndReasonMap`.
    default:
      return undefined
  }
}
