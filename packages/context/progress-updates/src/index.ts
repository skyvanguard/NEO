/**
 * Progress guidance for agents that share their work with the user.
 *
 * Ported by hand from upstream deepseek-harness (commit 4ed4fe5b48). Adapted to
 * the fork's system-prompt API, which takes a literal numeric `order` instead
 * of a named-order registry (`getSectionOrder`).
 *
 * @module @neo/progress-updates
 */

import type { Context } from '@neo/cordis'
import type {} from '@neo/system-prompt'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'progress-updates'

/** Service that owns scoped prompt sections. */
export const inject = ['systemPrompt']

/**
 * Prompt order of the progress-updates behavior section. Sits just after the
 * tool-guidance band (100–199), beside the other response-behavior guidance
 * (`ui:deliverable-file-references` at 190), so it reads as a late behavioral
 * instruction without displacing the persona or the tool docs. Kept distinct
 * from 200 (`mcp-resource-servers`) so neither depends on registration order.
 */
const PROGRESS_UPDATES_ORDER = 195

/** The durable guidance text. Kept stable so it never breaks the prompt prefix cache. */
const PROGRESS_UPDATES_PROMPT =
  'Send the user a 1–2 sentence update before starting and at natural checkpoints '
  + "so they can follow along. Say what you just found or finished, and what you're doing next."

/**
 * Register the progress-reporting guidance for the lifetime of `ctx`.
 * @param ctx - Scope in which the guidance applies.
 */
export function apply(ctx: Context): void {
  ctx.systemPrompt.section({
    name: 'behavior:progress-updates',
    order: PROGRESS_UPDATES_ORDER,
    text: PROGRESS_UPDATES_PROMPT,
  })
}
