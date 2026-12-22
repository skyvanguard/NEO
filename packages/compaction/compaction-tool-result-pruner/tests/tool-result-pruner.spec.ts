import { describe, expect, it } from 'vitest'
import { Context } from '@neo/cordis'
import { CallId , createMessage, createToolResultMessage } from '@neo/llm'
import type { ContentBlock } from '@neo/llm'
import SessionStore, {
  Session,
  SessionId,
} from '@neo/session'
import type { SurfaceEvent } from '@neo/session'
import * as SessionInvariant from '@neo/session/invariant'
import InvariantRegistry from '@neo/invariants'
import TokenMeter from '@neo/token-meter'
import ToolResultPruner, {
  codePointLength,
  DEFAULTS,
  PRUNE_MARKER,
  resolveConfig,
} from '@neo/compaction-tool-result-pruner'
import type { ToolResultPruneConfig } from '@neo/compaction-tool-result-pruner'

const MODEL = 'test-model'
const SMALL: ToolResultPruneConfig = {
  thresholdChars: 50,
  headChars: 4,
  tailChars: 3,
}

function service(config: ToolResultPruneConfig = SMALL): ToolResultPruner {
  const ctx = new Context()
  // Service constructors self-register, so `ctx.tokenMeter` resolves for the
  // shadow-price pricing without a full plugin boot.
  void new TokenMeter(ctx)
  return new ToolResultPruner(ctx, config)
}

/** Pricing oracle mirroring the service's estimator for expectations. */
const METER = new TokenMeter(new Context())

function appendToolStep(
  session: Session,
  turn: number,
  call: string,
  content: ContentBlock[],
  extra: Record<string, unknown> = {},
): number {
  const callId = CallId(call)
  session.append('turn/start', {
    turn,
  })
  session.append('step/start', { turn, step: 1 })
  session.append('assistant/message', {
    turn,
    step: 1,
    message: createMessage({
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: 'bash', arguments: '{}' }],
      source: {
        kind: 'model',
        ...{ provider: MODEL, model: MODEL },
      },
    }),
  }, { surfaceOp: 'append' })
  session.append('tool/call', { turn, step: 1, callId, name: 'bash', arguments: '{}' })
  const result = session.append('tool/result', {
    turn,
    step: 1,
    message: createToolResultMessage({ callId, content, isError: false }),
    ...extra,
  }, { surfaceOp: 'append' })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return result.seq
}

describe('tool-result pruning configuration', () => {
  it('resolves detached immutable defaults and partial overrides', () => {
    const raw = { thresholdChars: 100, headChars: 20, tailChars: 10 }
    const resolved = resolveConfig(raw)
    raw.headChars = 1
    expect(resolved).toEqual({ thresholdChars: 100, headChars: 20, tailChars: 10 })
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(DEFAULTS).toEqual({ thresholdChars: 8192, headChars: 4096, tailChars: 1024 })
    expect(Object.isFrozen(DEFAULTS)).toBe(true)
  })

  it('rejects stale keys, invalid scalars, and an output budget above threshold', () => {
    const bad = [
      [{ thresholdChars: 0 }, /thresholdChars .* positive integer/],
      [{ headChars: -1 }, /headChars .* non-negative integer/],
      [{ tailChars: 1.5 }, /tailChars .* non-negative integer/],
      [{ thresholdChars: 50, headChars: 20, tailChars: 20 }, /headChars \+ marker \+ tailChars/],
      [{ threshold: 10 }, /unknown key "threshold"/],
    ] as Array<[unknown, RegExp]>
    for (const [config, pattern] of bad) {
      expect(() => resolveConfig(config as ToolResultPruneConfig)).toThrow(pattern)
    }
  })
})

describe('ToolResultPruner content transform', () => {
  it('measures text code points only and skips content within threshold', () => {
    const prune = service()
    const blocks = [
      { type: 'text', text: 'a😀b' },
      { type: 'reasoning', text: 'not measured' },
    ] satisfies ContentBlock[]
    expect(prune.measureContent(blocks)).toBe(3)
    expect(prune.pruneContent(blocks)).toBeNull()
    expect(codePointLength('a😀b')).toBe(3)
  })

  it('keeps configured head and tail without splitting surrogate pairs', () => {
    const prune = service()
    const result = prune.pruneContent([{ type: 'text', text: '😀'.repeat(60) }])
    expect(result).toEqual([{
      type: 'text',
      text: `${'😀'.repeat(4)}${PRUNE_MARKER}${'😀'.repeat(3)}`,
    }])
    expect(prune.measureContent(result!)).toBeLessThanOrEqual(50)
    expect(result![0]).toMatchObject({ type: 'text' })
    expect((result![0] as { text: string }).text).not.toContain('\uFFFD')
  })

  it('preserves non-text blocks and their relative ordering across removed text', () => {
    const prune = service()
    const reasoning: ContentBlock = { type: 'reasoning', text: 'private-rich-block' }
    const call: ContentBlock = {
      type: 'tool-call',
      id: CallId('nested'),
      name: 'nested',
      arguments: '{}',
    }
    const result = prune.pruneContent([
      { type: 'text', text: 'A'.repeat(40) },
      reasoning,
      { type: 'text', text: 'B'.repeat(30) },
      call,
      { type: 'text', text: 'C'.repeat(30) },
    ])
    expect(result).toEqual([
      { type: 'text', text: `AAAA${PRUNE_MARKER}` },
      reasoning,
      call,
      { type: 'text', text: 'CCC' },
    ])
    expect(prune.measureContent(result!)).toBeLessThanOrEqual(50)
  })

  it('supports zero-sized head and tail while still shrinking', () => {
    const prune = service({
      thresholdChars: codePointLength(PRUNE_MARKER),
      headChars: 0,
      tailChars: 0,
    })
    const result = prune.pruneContent([{ type: 'text', text: 'x'.repeat(100) }])
    expect(result).toEqual([{ type: 'text', text: PRUNE_MARKER }])
    expect(prune.measureContent(result!)).toBe(prune.config.thresholdChars)
  })
})

describe('ToolResultPruner session transaction', () => {
  it('prunes a stable snapshot, preserves all data, and cites the replaced result', () => {
    const session = Session.create(SessionId('preserve'))
    const originalSeq = appendToolStep(session, 1, 'one', [{
      type: 'text',
      text: 'x'.repeat(100),
    }], {
      isError: true,
      error: { name: 'ExitError', code: 'EXIT_1' },
      meta: { diff: ['a', 'b'] },
      futureField: { nested: true },
    })
    session.append('turn/start', {
      turn: 2,
    })

    const result = service().pruneSession(session)
    expect(result.pruned).toHaveLength(1)
    expect(result.charsRemoved).toBeGreaterThan(0)
    const entry = result.pruned[0]!
    expect(entry).toMatchObject({ originalSeq, callId: CallId('one'), charsBefore: 100 })
    expect(entry.charsAfter).toBeLessThanOrEqual(50)

    const original = session.events[originalSeq]!
    const replacement = session.events[entry.replacementSeq]! as SurfaceEvent
    expect(original).toMatchObject({
      type: 'tool/result',
      data: {
        message: {
          content: [{
            type: 'tool-result',
            content: [{ type: 'text', text: 'x'.repeat(100) }],
          }],
        },
      },
    })
    expect(replacement).toMatchObject({
      type: 'tool/result',
      data: {
        turn: 1,
        step: 1,
        isError: true,
        message: {
          source: { kind: 'tool', callId: CallId('one') },
        },
        error: { name: 'ExitError', code: 'EXIT_1' },
        meta: { diff: ['a', 'b'] },
        futureField: { nested: true },
      },
      surfaceOp: { op: 'replace', start: originalSeq, end: originalSeq },
      sourceEventSeqs: [originalSeq],
    })
    expect(session.surface.nodes).not.toContain(originalSeq)

    // Shadow-price protocol: the metering event sits directly before the
    // replacement and prices the shadowed node with the shared estimator.
    if (original.type !== 'tool/result') throw new Error('original is not a tool/result')
    expect(session.events[entry.replacementSeq - 1]).toMatchObject({
      type: 'compaction/prune',
      data: {
        shadowedRange: { start: originalSeq, end: originalSeq },
        shadowedSeqs: [originalSeq],
        shadowedTokenCount: METER.estimateMessage(original.data.message),
      },
    })
  })

  it('prunes multiple results, skips short ones, and converges in one pass', () => {
    const session = Session.create(SessionId('multiple'))
    appendToolStep(session, 1, 'a', [{ type: 'text', text: 'A'.repeat(100) }])
    appendToolStep(session, 2, 'b', [{ type: 'text', text: 'short' }])
    appendToolStep(session, 3, 'c', [{ type: 'text', text: 'C'.repeat(80) }])
    session.append('turn/start', {
      turn: 4,
    })
    const prune = service()
    const first = prune.pruneSession(session)
    const second = prune.pruneSession(session)
    expect(first.pruned.map(entry => entry.callId)).toEqual([CallId('a'), CallId('c')])
    expect(first.charsRemoved).toBe(
      first.pruned.reduce((sum, entry) => sum + entry.charsBefore - entry.charsAfter, 0),
    )
    expect(second).toEqual({ pruned: [], charsRemoved: 0 })
  })

  it('previews exactly what a pass removes without appending anything', () => {
    const session = Session.create(SessionId('preview'))
    appendToolStep(session, 1, 'a', [{ type: 'text', text: 'A'.repeat(100) }])
    appendToolStep(session, 2, 'b', [{ type: 'text', text: 'short' }])
    appendToolStep(session, 3, 'c', [{ type: 'text', text: 'C'.repeat(80) }])
    session.append('turn/start', {
      turn: 4,
    })
    const prune = service()
    const seq = session.seq
    const pressure = METER.measure(session).totalTokens

    const preview = prune.previewSession(session)
    expect(session.seq).toBe(seq)
    expect(session.surface.replaceGeneration).toBe(0)

    const result = prune.pruneSession(session)
    expect(preview).toEqual({
      replacements: 2,
      charsRemoved: result.charsRemoved,
      tokensRemoved: pressure - METER.measure(session).totalTokens,
    })
    expect(preview.tokensRemoved).toBeGreaterThan(0)
    expect(prune.previewSession(session)).toEqual({ replacements: 0, charsRemoved: 0, tokensRemoved: 0 })
  })

  it('stops pruning once the caller reports the pressure is relieved', () => {
    // Every replacement rewrites a surface node, which breaks the cached
    // request prefix from that node on: once the budget is met, further
    // rewrites only cost cache and information.
    const session = Session.create(SessionId('budget'))
    appendToolStep(session, 1, 'a', [{ type: 'text', text: 'A'.repeat(100) }])
    appendToolStep(session, 2, 'b', [{ type: 'text', text: 'B'.repeat(100) }])
    appendToolStep(session, 3, 'c', [{ type: 'text', text: 'C'.repeat(100) }])
    session.append('turn/start', {
      turn: 4,
    })
    let checks = 0
    const result = service().pruneSession(session, { relieved: () => { checks += 1; return checks >= 2 } })
    expect(result.pruned.map(entry => entry.callId)).toEqual([CallId('a'), CallId('b')])
    expect(checks).toBe(2)
  })

  it('replays to the identical pruned model messages', () => {
    const session = Session.create(SessionId('replay'))
    appendToolStep(session, 1, 'a', [{ type: 'text', text: 'A'.repeat(100) }])
    session.append('turn/start', {
      turn: 2,
    })
    service().pruneSession(session)
    const replay = Session.create(session.id, [...session.events])
    expect(replay.deriveMessages()).toEqual(session.deriveMessages())
    expect(replay.surface.replaceGeneration).toBe(session.surface.replaceGeneration)
  })

  it('runs under real invariants between closed steps but not outside a turn', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(InvariantRegistry)
    await ctx.plugin(SessionInvariant)
    await ctx.plugin(TokenMeter)
    const prune = new ToolResultPruner(ctx, SMALL)
    const session = ctx.sessions.create(SessionId('invariants'))
    appendToolStep(session, 1, 'a', [{ type: 'text', text: 'A'.repeat(100) }])
    expect(() => prune.pruneSession(session)).toThrow(/outside any open turn/)
    session.append('turn/start', {
      turn: 2,
    })
    expect(() => prune.pruneSession(session)).not.toThrow()
  })
})

describe('ToolResultPruner age-aware masking (COMPACT-2)', () => {
  const NORMAL: ToolResultPruneConfig = { thresholdChars: 200, headChars: 20, tailChars: 20 }

  function threeSteps(id: string): Session {
    const session = Session.create(SessionId(id))
    appendToolStep(session, 1, 'a', [{ type: 'text', text: 'A'.repeat(100) }])
    appendToolStep(session, 2, 'b', [{ type: 'text', text: 'B'.repeat(100) }])
    appendToolStep(session, 3, 'c', [{ type: 'text', text: 'C'.repeat(100) }])
    session.append('turn/start', { turn: 4 })
    return session
  }

  it('leaves every result alone without a policy when all fit the normal budget', () => {
    // 100 chars < 200: the default pass (no ageMask) is a no-op, proving the
    // option is purely additive.
    expect(service(NORMAL).pruneSession(threeSteps('none'))).toEqual({ pruned: [], charsRemoved: 0 })
  })

  it('masks older results against the tighter budget while sparing the newest', () => {
    const session = threeSteps('aged')
    const result = service(NORMAL).pruneSession(session, {
      ageMask: { keepRecent: 1, oldBudget: SMALL },
    })
    // Oldest-first surface order: a and b are "old" and get masked to <=50; c is
    // exempt, so it never appears in the pruned list and stays whole.
    expect(result.pruned.map(entry => entry.callId)).toEqual([CallId('a'), CallId('b')])
    expect(result.charsRemoved).toBeGreaterThan(0)
    for (const entry of result.pruned) {
      expect(entry.charsBefore).toBe(100)
      expect(entry.charsAfter).toBeLessThanOrEqual(50)
    }
  })

  it('previews an age-masked pass under the same policy', () => {
    const session = threeSteps('aged-preview')
    const prune = service(NORMAL)
    const policy = { ageMask: { keepRecent: 1, oldBudget: SMALL } }
    expect(prune.previewSession(session).replacements).toBe(0)

    const preview = prune.previewSession(session, policy)
    expect(preview.replacements).toBe(2)
    expect(preview.charsRemoved).toBe(prune.pruneSession(session, policy).charsRemoved)
  })

  it('treats nothing as old when keepRecent covers every result', () => {
    // oldBefore = max(0, 3 - 5) = 0, so every candidate uses the normal budget.
    expect(service(NORMAL).pruneSession(threeSteps('keep-all'), {
      ageMask: { keepRecent: 5, oldBudget: SMALL },
    })).toEqual({ pruned: [], charsRemoved: 0 })
  })

  it('rejects a non-integer or negative keepRecent', () => {
    for (const keepRecent of [-1, 1.5]) {
      expect(() => service(NORMAL).pruneSession(threeSteps(`bad-${keepRecent}`), {
        ageMask: { keepRecent, oldBudget: SMALL },
      })).toThrow(/keepRecent .* non-negative integer/)
    }
  })

  it('treats every result as old when keepRecent is 0', () => {
    const result = service(NORMAL).pruneSession(threeSteps('all-old'), {
      ageMask: { keepRecent: 0, oldBudget: SMALL },
    })
    expect(result.pruned.map(entry => entry.callId)).toEqual([CallId('a'), CallId('b'), CallId('c')])
    for (const entry of result.pruned) expect(entry.charsAfter).toBeLessThanOrEqual(50)
  })

  it('inherits the service budget for omitted oldBudget fields, not the package defaults', () => {
    // Service threshold 2000 (so 100-char results never prune normally); the old
    // budget names only thresholdChars 50 and inherits head 4 / tail 3 from the
    // service, NOT DEFAULTS (4096/1024, which would have been laxer than 2000).
    const result = service({ thresholdChars: 2000, headChars: 4, tailChars: 3 }).pruneSession(
      threeSteps('inherit'),
      { ageMask: { keepRecent: 1, oldBudget: { thresholdChars: 50 } } },
    )
    expect(result.pruned.map(entry => entry.callId)).toEqual([CallId('a'), CallId('b')])
    for (const entry of result.pruned) expect(entry.charsAfter).toBeLessThanOrEqual(50)
  })

  it('inherits the service threshold when oldBudget names only head and tail', () => {
    // threshold omitted -> inherits the service's 60; head/tail 0 mask to the marker.
    const result = service({ thresholdChars: 60, headChars: 4, tailChars: 3 }).pruneSession(
      threeSteps('marker-only'),
      { ageMask: { keepRecent: 0, oldBudget: { headChars: 0, tailChars: 0 } } },
    )
    expect(result.pruned.map(entry => entry.callId)).toEqual([CallId('a'), CallId('b'), CallId('c')])
  })

  it('rejects an oldBudget looser than the service budget', () => {
    expect(() => service(NORMAL).pruneSession(threeSteps('looser'), {
      ageMask: { keepRecent: 1, oldBudget: { thresholdChars: 300 } },
    })).toThrow(/must not exceed the service thresholdChars/)
  })
})
