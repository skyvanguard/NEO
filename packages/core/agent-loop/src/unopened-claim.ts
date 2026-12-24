/**
 * Inbox input claimed for a step that never started: the batch the loop
 * records at each claim, its return to the pending lists it left, and its
 * reconstruction from a log whose last turn the resume repair closed as
 * interrupted.
 * @module @neo/agent-loop/unopened-claim
 */

import type { Inbox, InboxTarget } from '@neo/agent'
import type { Session, UserMessage } from '@neo/session'

/** Messages claimed for a step that has not started, keyed by the pending list each one left. */
export type UnopenedClaim = Readonly<Record<InboxTarget, readonly UserMessage[]>>

/** The pending lists in claim order: all next-step input, then one queued turn. */
const CLAIM_ORDER = ['next-step', 'next-turn'] as const

/**
 * Read the batch `inbox.claim(target)` is about to remove. Reading before the
 * claim keeps a claim that fails between its two splices returnable.
 * @param inbox - the inbox before the claim.
 * @param target - whether the claim also takes one queued turn.
 * @returns copies of the lists the claim removes, in pending order.
 */
export function proposedClaim(inbox: Inbox, target: InboxTarget): UnopenedClaim {
  return {
    'next-step': [...inbox.nextStep],
    'next-turn': target === 'next-turn' ? inbox.nextTurn.slice(0, 1) : [],
  }
}

/**
 * Insert a claim at the head of the pending lists it left, keeping its order.
 * Each insertion is an ordinary `agent/inbox/spliced` event and publishes
 * `agent/inbox/inserted` per message. A message that is pending again is
 * skipped, so a listener that requeued part of the batch cannot make the
 * return violate pending-identity uniqueness. Pending identities are read
 * again for each list because an insertion notifies listeners synchronously.
 * @param inbox - the inbox the claim was removed from.
 * @param claim - the messages to return.
 * @throws when the session refuses an insertion; a list returned before the failure stays returned.
 */
export function returnClaim(inbox: Inbox, claim: UnopenedClaim): void {
  for (const target of CLAIM_ORDER) {
    const pending = new Set([...inbox.nextStep, ...inbox.nextTurn].map(message => message.id))
    inbox.splice(target, 0, 0, claim[target].filter(message => !pending.has(message.id)))
  }
}

/**
 * Fold a session log into the claim its last turn left without a step. A
 * removal without an `outcome` is a claim; `turn/start`, `step/start`, and
 * every `turn/end` other than `interrupted` settle it, and a message inserted
 * again is pending rather than claimed. Only the resume repair records an `interrupted` turn
 * end, so the result is empty for a fresh session and after any closed turn.
 * The log is the one {@link Inbox} already validated; the fork seed is skipped
 * as it is there.
 * @param session - the session whose own events are folded.
 * @returns the messages to return to the inbox, keyed by the list each one left.
 */
export function interruptedClaim(session: Session): UnopenedClaim {
  const pending: Record<InboxTarget, UserMessage[]> = { 'next-step': [], 'next-turn': [] }
  let claim: UnopenedClaim = { 'next-step': [], 'next-turn': [] }
  for (const event of session.events.slice(session.header.seedLength ?? 0)) {
    switch (event.type) {
      case 'agent/inbox/spliced': {
        const { target, start, removedCount, inserted, outcome } = event.data
        const removed = pending[target].splice(start, removedCount ?? 0, ...inserted)
        const claimed = outcome === undefined ? { ...claim, [target]: [...claim[target], ...removed] } : claim
        const reinserted = new Set(inserted.map(message => message.id))
        claim = {
          'next-step': claimed['next-step'].filter(message => !reinserted.has(message.id)),
          'next-turn': claimed['next-turn'].filter(message => !reinserted.has(message.id)),
        }
        break
      }
      // A turn claims after its `turn/start`, so only the most recent turn's
      // claim survives: an earlier interrupted turn's claim is not restored.
      case 'turn/start':
      case 'step/start':
        claim = { 'next-step': [], 'next-turn': [] }
        break
      case 'turn/end':
        if (event.data.reason.kind !== 'interrupted') claim = { 'next-step': [], 'next-turn': [] }
        break
      // Other session events neither claim inbox input nor settle a claim.
      default:
        break
    }
  }
  return claim
}
