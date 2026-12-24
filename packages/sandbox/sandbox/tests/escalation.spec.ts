/**
 * Tests for the shared escalation vocabulary and choreography: the widening
 * ladder, the argument-pairing validation, the model-facing markers, and
 * {@link approveEscalation}'s ordered fail-closed sequence. Both enforcing tool
 * families (`@neo/tool-bash`, `@neo/tool-fs`) delegate here, so the ordering and
 * verbatim texts are pinned once, next to the vocabulary that owns them.
 */

import { describe, expect, it } from 'vitest'
import {
  ESCALATION_TARGETS,
  WIDER_MODES,
  approveEscalation,
  escalationHintMarker,
  sandboxDenialMarker,
  validateEscalationArgs,
} from '@neo/sandbox'
import type { EscalationApprover, EscalationOutcome } from '@neo/sandbox'

describe('the strictly-wider ladder', () => {
  it('read-only escalates to either wider mode; workspace-write only to full access', () => {
    expect(WIDER_MODES['read-only']).toEqual(['workspace-write', 'danger-full-access'])
    expect(WIDER_MODES['workspace-write']).toEqual(['danger-full-access'])
    expect(WIDER_MODES['danger-full-access']).toBeUndefined()
  })

  it('the target enum is the closed set every session could escalate TO (read-only is the floor)', () => {
    expect(ESCALATION_TARGETS).toEqual(['workspace-write', 'danger-full-access'])
  })
})

describe('validateEscalationArgs', () => {
  it('accepts neither field, or both with a non-empty justification', () => {
    expect(() => { validateEscalationArgs(undefined, undefined) }).not.toThrow()
    expect(() => { validateEscalationArgs('workspace-write', 'because the workspace needs it') }).not.toThrow()
  })

  it('rejects one field without the other, and a blank justification', () => {
    expect(() => { validateEscalationArgs('workspace-write', undefined) }).toThrow(/requires a justification/)
    expect(() => { validateEscalationArgs(undefined, 'orphan reason') }).toThrow(/only valid together with sandbox_permissions/)
    expect(() => { validateEscalationArgs('workspace-write', '   ') }).toThrow(/non-empty sentence/)
  })
})

describe('the model-facing markers', () => {
  it('the denial marker names the mode', () => {
    expect(sandboxDenialMarker('read-only')).toBe('[sandbox: file access denied under read-only mode]')
    expect(sandboxDenialMarker('workspace-write')).toBe('[sandbox: file access denied under workspace-write mode]')
  })

  it('the hint marker names the family subject', () => {
    expect(escalationHintMarker('command')).toContain('retry this exact command once with sandbox_permissions')
    expect(escalationHintMarker('operation')).toContain('retry this exact operation once with sandbox_permissions')
  })
})

describe('approveEscalation', () => {
  const req = (over: Partial<Parameters<typeof approveEscalation>[0]> = {}) => ({
    requestedMode: 'workspace-write',
    justification: 'the user asked to write in the workspace',
    effectiveMode: 'read-only' as const,
    subject: 'command',
    ...over,
  })
  /** An approver that records the request and returns a fixed outcome. */
  const approver = (outcome: EscalationOutcome, sink?: (req: unknown) => void): EscalationApprover => ({
    request: async (request) => { sink?.(request); return outcome },
  })
  const ingredients = (over: Partial<Parameters<typeof approveEscalation>[1]> = {}) => ({
    approver: approver('allowed-once'),
    agent: {},
    callId: 'call-1',
    toolName: 'bash',
    ...over,
  })

  it('grants: returns the requested mode, asking through the approver with the audit reason', async () => {
    const seen: { reason?: string }[] = []
    const granted = await approveEscalation(req(), ingredients({ approver: approver('allowed-once', r => seen.push(r as { reason?: string })) }))
    expect(granted).toBe('workspace-write')
    expect(seen[0]?.reason).toBe('escalate sandbox to workspace-write: the user asked to write in the workspace')
  })

  it('forwards the call signal to the approval request and omits the field without one', async () => {
    const seen: unknown[] = []
    const spy = approver('allowed-once', r => seen.push(r))
    const signal = new AbortController().signal
    await approveEscalation(req(), ingredients({ approver: spy, signal }))
    await approveEscalation(req(), ingredients({ approver: spy }))
    expect(seen[0]).toMatchObject({ signal })
    expect(seen[1]).not.toHaveProperty('signal')
  })

  // The ladder order, weakest first, stated independently of WIDER_MODES so the
  // matrix below checks the table instead of restating it.
  const MODES = ['read-only', 'workspace-write', 'danger-full-access'] as const
  const pairs = MODES.flatMap((requestedMode, requestedRank) => MODES.map((effectiveMode, effectiveRank) => ({
    requestedMode,
    effectiveMode,
    widens: requestedRank > effectiveRank,
  })))

  it.each(pairs.filter(pair => pair.widens))(
    'a wider $requestedMode target over the effective $effectiveMode mode is granted only by an approval',
    async ({ requestedMode, effectiveMode }) => {
      const seen: unknown[] = []
      const request = req({ requestedMode, effectiveMode })
      await expect(approveEscalation(request, ingredients({ approver: approver('allowed-once', r => seen.push(r)) })))
        .resolves.toBe(requestedMode)
      expect(seen).toHaveLength(1)
      await expect(approveEscalation(request, ingredients({ approver: approver('rejected') }))).rejects.toThrow(/the user rejected/)
      await expect(approveEscalation(request, ingredients({ approver: approver('cancelled') }))).rejects.toThrow(/was cancelled/)
      await expect(approveEscalation(request, ingredients({ approver: approver('unavailable') }))).rejects.toThrow(/no approval channel/)
      await expect(approveEscalation(request, ingredients({ approver: undefined }))).rejects.toThrow(/no approval service is composed/)
      await expect(approveEscalation(request, ingredients({ agent: undefined }))).rejects.toThrow(/no agent to route it through/)
    },
  )

  it.each(pairs.filter(pair => !pair.widens))(
    'a $requestedMode target under the effective $effectiveMode mode keeps that mode without asking',
    async ({ requestedMode, effectiveMode }) => {
      const seen: unknown[] = []
      const request = req({ requestedMode, effectiveMode })
      // An approver that would grant, and one that would reject, both go unasked:
      // the result is the effective mode and never depends on an approval outcome.
      for (const outcome of ['allowed-once', 'rejected'] as const) {
        await expect(approveEscalation(request, ingredients({ approver: approver(outcome, r => seen.push(r)) })))
          .resolves.toBe(effectiveMode)
      }
      await expect(approveEscalation(request, ingredients({ approver: undefined, agent: undefined })))
        .resolves.toBe(effectiveMode)
      expect(seen).toEqual([])
    },
  )

  it.each([
    ['unknown-mode', 'read-only'],
    ['read-only', 'unknown-mode'],
    ['workspace-write', 'unknown-mode'],
    // Names every object inherits must not read as ladder entries.
    ['constructor', 'read-only'],
    ['danger-full-access', 'constructor'],
    ['__proto__', 'workspace-write'],
    ['workspace-write', 'toString'],
    // Mode names match exactly: no case folding, no trimming, no empty default.
    ['', 'read-only'],
    ['Workspace-Write', 'read-only'],
    [' workspace-write', 'read-only'],
    ['danger-full-access', 'Read-Only'],
  ])('a "%s" target against an effective "%s" mode is unsupported and never asks', async (requestedMode, effectiveMode) => {
    const seen: unknown[] = []
    const spy = ingredients({ approver: approver('allowed-once', r => seen.push(r)) })
    await expect(approveEscalation(req({ requestedMode, effectiveMode: effectiveMode as never }), spy))
      .rejects.toThrow(`unsupported sandbox escalation from "${effectiveMode}" to "${requestedMode}"`)
    expect(seen).toEqual([])
  })

  it.each(['unknown-mode', 'constructor'])('an equal "%s" pair outside the ladder returns the effective mode unchanged without asking', async (mode) => {
    const seen: unknown[] = []
    const spy = ingredients({ approver: approver('allowed-once', r => seen.push(r)) })
    await expect(approveEscalation(req({ requestedMode: mode, effectiveMode: mode as never }), spy))
      .resolves.toBe(mode)
    expect(seen).toEqual([])
  })

  it('a missing approval service and an agent-less call each fail closed with distinct text', async () => {
    await expect(approveEscalation(req(), ingredients({ approver: undefined }))).rejects.toThrow(/no approval service is composed/)
    await expect(approveEscalation(req(), ingredients({ agent: undefined }))).rejects.toThrow(/no agent to route it through/)
  })

  it('maps each non-grant outcome to its distinct verbatim text (subject in the rejection)', async () => {
    await expect(approveEscalation(req({ subject: 'operation' }), ingredients({ approver: approver('rejected') })))
      .rejects.toThrow('the user rejected escalating this operation to "workspace-write"')
    await expect(approveEscalation(req(), ingredients({ approver: approver('cancelled') })))
      .rejects.toThrow('approval for escalating to "workspace-write" was cancelled')
    await expect(approveEscalation(req(), ingredients({ approver: approver('unavailable') })))
      .rejects.toThrow('no approval channel is available')
  })

  it('an outcome outside the closed union trips the exhaustiveness guard (defensive)', async () => {
    await expect(approveEscalation(req(), ingredients({ approver: approver('bogus' as never) }))).rejects.toThrow()
  })
})
