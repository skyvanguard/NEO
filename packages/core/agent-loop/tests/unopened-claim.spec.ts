/**
 * Input the loop claims for a step that never starts: a failed or stopped turn
 * returns it to the inbox lists it left, and a resume after a process exit
 * restores it from the log.
 * @module @neo/agent-loop/tests/unopened-claim
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@neo/cordis'
import LlmRuntime, { createUserMessage } from '@neo/llm'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId } from '@neo/session'
import type { SessionEvent, UserMessage } from '@neo/session'
import SystemPrompt from '@neo/system-prompt'
import ToolRuntime, { defineContentToolFixture } from '@neo/tools'
import AgentRegistry, { type Agent, type PreStepDecision } from '@neo/agent'
import JsonlSessionPersistence from '@neo/session-persistence-jsonl'
import AgentLoop from '@neo/agent-loop'
import { MockAdapter, textResponse, toolCallResponse } from './mock-adapter.ts'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

async function harness(adapter: MockAdapter, root?: string): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop, { agents: [] })
  if (root !== undefined) await ctx.plugin(JsonlSessionPersistence, { root })
  ctx.llm.registerAdapter(['mock'], adapter)
  return ctx
}

function create(ctx: Context, id: string): Agent {
  return ctx.agentLoop.create(SessionId(id), { provider: 'mock', model: 'mock' })
}

function user(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

function context(text: string): UserMessage {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'plugin', plugin: 'test' } })
}

/** The text of each message, in order. */
function texts(messages: readonly { content: readonly { type: string; text?: string }[] }[]): string[] {
  return messages.map(message =>
    message.content.flatMap(block => block.type === 'text' && block.text !== undefined ? [block.text] : []).join(''))
}

/** The text of every `user/message` the log admitted, in order. */
function admitted(agent: Agent): string[] {
  return texts(agent.session.events.flatMap(event => event.type === 'user/message' ? [event.data] : []))
}

function turnEnds(agent: Agent): string[] {
  return agent.session.events.flatMap(event => event.type === 'turn/end' ? [event.data.reason.kind] : [])
}

/** Block the first proposed step inside `agent/pre-step` until released. */
function gatePreStep(ctx: Context): { entered: Promise<undefined>; release: () => void } {
  const entered = Promise.withResolvers<undefined>()
  const released = Promise.withResolvers<undefined>()
  ctx.on('agent/pre-step', async (_payload, next) => {
    entered.resolve(undefined)
    await released.promise
    return next()
  })
  return { entered: entered.promise, release: () => { released.resolve(undefined) } }
}

describe('a claim whose step never starts, in one process', () => {
  it('returns the prompt ahead of later queued work when pre-step throws, and the next wake runs it first', async () => {
    const adapter = new MockAdapter([textResponse('one'), textResponse('two'), textResponse('three')])
    const ctx = await harness(adapter)
    const agent = create(ctx, 'returned-on-throw')
    let fail = true
    ctx.on('agent/pre-step', (_payload, next) => {
      if (!fail) return next()
      fail = false
      throw new Error('pre-step failed')
    })
    const inserted: string[] = []
    ctx.on('agent/inbox/inserted', ({ message }) => { inserted.push(...texts([message])) })
    const first = user('first')

    agent.followup(first)
    agent.followup(user('second'))
    await agent.whenIdle()

    expect(texts(agent.inbox.nextTurn)).toEqual(['first', 'second'])
    expect(inserted).toEqual(['first', 'second', 'first'])
    expect(admitted(agent)).toEqual([])
    expect(adapter.requests).toHaveLength(0)
    expect(turnEnds(agent)).toEqual(['error'])
    // The return is an ordinary insertion at the head, recorded inside the failed turn.
    expect(agent.session.events.slice(-2)).toMatchObject([
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: first.id }] } },
      { type: 'turn/end', data: { turn: 1 } },
    ])
    expect(agent.session.events.at(-2)?.type === 'agent/inbox/spliced'
      && agent.session.events.at(-2)?.data).not.toHaveProperty('removedCount')

    agent.followup(user('third'))
    await agent.whenIdle()
    expect(admitted(agent)).toEqual(['first', 'second', 'third'])
    expect(agent.inbox.hasPending).toBe(false)
    expect(turnEnds(agent)).toEqual(['error', 'completed', 'completed', 'completed'])
  })

  it('returns each message to the list it left, so the next wake proposes the same batch', async () => {
    const adapter = new MockAdapter([textResponse('prompt ran'), textResponse('wake ran')])
    const ctx = await harness(adapter)
    const agent = create(ctx, 'returned-to-origin')
    let fail = true
    ctx.on('agent/pre-step', ({ agent: subject, messages }, next) => {
      if (!fail) return next()
      fail = false
      // A listener may rewrite the offered array; the return uses the loop's own record.
      messages.splice(0)
      subject.inject(context('staged during pre-step'))
      throw new Error('pre-step failed')
    })

    agent.inject(context('context a'))
    agent.inject(context('context b'))
    agent.followup(user('prompt'))
    await agent.whenIdle()

    expect(texts(agent.inbox.nextStep)).toEqual(['context a', 'context b', 'staged during pre-step'])
    expect(texts(agent.inbox.nextTurn)).toEqual(['prompt'])
    expect(agent.status).toBe('idle')

    agent.followup(user('wake'))
    await agent.whenIdle()
    expect(admitted(agent)).toEqual(['context a', 'context b', 'staged during pre-step', 'prompt', 'wake'])
    expect(adapter.requests).toHaveLength(2)
  })

  it('returns the prompt when prompt assembly fails before the pre-step waterfall', async () => {
    const adapter = new MockAdapter([textResponse('prompt ran'), textResponse('wake ran')])
    const ctx = await harness(adapter)
    const agent = create(ctx, 'returned-on-assembly-failure')
    let fail = true
    let offered = 0
    ctx.on('system-prompt/assemble', (_assembly, _context, next) => {
      if (!fail) return next()
      fail = false
      throw new Error('assembly failed')
    })
    ctx.on('agent/pre-step', (_payload, next) => {
      offered += 1
      return next()
    })

    agent.followup(user('prompt'))
    await agent.whenIdle()

    expect(offered).toBe(0)
    expect(texts(agent.inbox.nextTurn)).toEqual(['prompt'])
    expect(turnEnds(agent)).toEqual(['error'])

    agent.followup(user('wake'))
    await agent.whenIdle()
    expect(admitted(agent)).toEqual(['prompt', 'wake'])
    expect(turnEnds(agent)).toEqual(['error', 'completed', 'completed'])
  })

  it('returns the prompt when a stop that keeps the inbox interrupts pre-step', async () => {
    const adapter = new MockAdapter([textResponse('stopped ran'), textResponse('wake ran')])
    const ctx = await harness(adapter)
    const agent = create(ctx, 'returned-on-stop')
    const gate = gatePreStep(ctx)

    agent.followup(user('stopped'))
    await gate.entered
    expect(agent.inbox.nextTurn).toEqual([])
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    gate.release()
    await agent.whenIdle()

    expect(texts(agent.inbox.nextTurn)).toEqual(['stopped'])
    expect(turnEnds(agent)).toEqual(['aborted'])
    expect(agent.session.events.some(event =>
      event.type === 'agent/inbox/spliced' && event.data.outcome === 'canceled')).toBe(false)

    agent.followup(user('wake'))
    await agent.whenIdle()
    expect(admitted(agent)).toEqual(['stopped', 'wake'])
  })

  it('drops the claimed prompt when a stop that clears the inbox interrupts pre-step', async () => {
    const ctx = await harness(new MockAdapter([]))
    const agent = create(ctx, 'dropped-on-clear')
    const gate = gatePreStep(ctx)

    agent.followup(user('stopped'))
    agent.followup(user('queued behind'))
    await gate.entered
    agent.cancel({ kind: 'user' })
    gate.release()
    await agent.whenIdle()

    expect(agent.inbox.hasPending).toBe(false)
    expect(turnEnds(agent)).toEqual(['aborted'])
    // Only the two sends inserted anything: the cleared claim is not returned.
    expect(agent.session.events.filter(event =>
      event.type === 'agent/inbox/spliced' && event.data.inserted.length > 0)).toHaveLength(2)
  })

  it('returns steering claimed for a later step of the turn to next-step', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('c1', 'echo', {}),
      textResponse('wake ran'),
    ])
    const ctx = await harness(adapter)
    const agent = create(ctx, 'returned-mid-turn')
    ctx.tools.register(defineContentToolFixture({
      name: 'echo', description: 'echo', parameters: {},
      async execute() {
        agent.steer(user('steering'))
        return [{ type: 'text', text: 'echoed' }]
      },
    }))
    let fail = true
    ctx.on('agent/pre-step', ({ step }, next) => {
      if (!fail || step !== 2) return next()
      fail = false
      throw new Error('second pre-step failed')
    })

    agent.followup(user('prompt'))
    await agent.whenIdle()

    expect(turnEnds(agent)).toEqual(['error'])
    expect(admitted(agent)).toEqual(['prompt'])
    expect(texts(agent.inbox.nextStep)).toEqual(['steering'])
    expect(agent.inbox.nextTurn).toEqual([])

    agent.followup(user('wake'))
    await agent.whenIdle()
    expect(admitted(agent)).toEqual(['prompt', 'steering', 'wake'])
  })

  it('skips a claimed message that a listener already requeued', async () => {
    const ctx = await harness(new MockAdapter([]))
    const agent = create(ctx, 'requeued-by-listener')
    ctx.on('agent/pre-step', ({ agent: subject, messages }) => {
      // The goal driver restores claimed step context this way before it gives up its round.
      subject.inbox.prepend('next-step', messages[0]!)
      throw new Error('pre-step failed')
    })
    const errors: unknown[] = []
    ctx.on('agent/error', ({ error }) => { errors.push(error) })

    agent.inject(context('requeued context'))
    agent.followup(user('prompt'))
    await agent.whenIdle()

    expect(texts(agent.inbox.nextStep)).toEqual(['requeued context'])
    expect(texts(agent.inbox.nextTurn)).toEqual(['prompt'])
    expect(errors).toEqual([expect.objectContaining({ message: 'pre-step failed' })])
  })

  it('leaves the claim settled once its step started, even if the request fails', async () => {
    const ctx = await harness(new MockAdapter([]))
    const agent = create(ctx, 'settled-at-step-start')
    ctx.on('agent/request', () => { throw new Error('route refused') })

    agent.followup(user('claimed'))
    await agent.whenIdle()

    expect(admitted(agent)).toEqual(['claimed'])
    expect(turnEnds(agent)).toEqual(['error'])
    expect(agent.inbox.hasPending).toBe(false)
  })

  it('returns the prompt when the step boundary cannot be recorded', async () => {
    const adapter = new MockAdapter([textResponse('recovered')])
    const ctx = await harness(adapter)
    const agent = create(ctx, 'step-start-refused')
    let refuse = true
    ctx.on('internal/dispatch', (_mode, name, args) => {
      if (name !== 'session/event' || !refuse) return
      if ((args[1] as SessionEvent).type !== 'step/start') return
      refuse = false
      throw new Error('step/start refused')
    })

    agent.followup(user('prompt'))
    await agent.whenIdle()

    expect(texts(agent.inbox.nextTurn)).toEqual(['prompt'])
    expect(admitted(agent)).toEqual([])
    expect(agent.session.events.some(event => event.type === 'step/start')).toBe(false)

    agent.steer(user('wake'))
    await agent.whenIdle()
    expect(admitted(agent)).toEqual(['wake', 'prompt'])
  })

  it('does not return a claim that an empty decision dropped when a later turn stops early', async () => {
    const adapter = new MockAdapter([textResponse('answered')])
    const ctx = await harness(adapter)
    const agent = create(ctx, 'dropped-by-empty-decision')
    ctx.on('agent/pre-step', async ({ step }, next): Promise<PreStepDecision> => {
      const decision = await next()
      return step === 2 ? { kind: 'enter', messages: [] } : decision
    })
    let staged = false
    ctx.on('agent/turn-stopping', () => {
      if (staged) return
      staged = true
      agent.inject(context('dropped by the empty decision'))
      agent.followup(user('queued for turn two'))
    })
    // The next turn stops at its boundary, before it claims anything.
    ctx.on('session/event', (session, event) => {
      if (session === agent.session && event.type === 'turn/start' && event.data.turn === 2) {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
      }
    })

    agent.followup(user('prompt'))
    await agent.whenIdle()

    expect(turnEnds(agent)).toEqual(['completed', 'aborted'])
    expect(agent.inbox.nextStep).toEqual([])
    expect(texts(agent.inbox.nextTurn)).toEqual(['queued for turn two'])
  })

  it('reports a refused return and still closes the turn with the original failure', async () => {
    const ctx = await harness(new MockAdapter([]))
    const agent = create(ctx, 'return-refused')
    const errors: unknown[] = []
    ctx.on('agent/error', ({ error }) => { errors.push(error) })
    ctx.on('agent/pre-step', () => { throw new Error('pre-step failed') })

    agent.followup(user('unreturnable'))
    const append = agent.session.append.bind(agent.session) as (...args: unknown[]) => never
    vi.spyOn(agent.session, 'append').mockImplementation((type, ...rest) => {
      if (type === 'agent/inbox/spliced') throw new Error('append unavailable')
      return append(type, ...rest)
    })
    await agent.whenIdle()

    expect(agent.inbox.hasPending).toBe(false)
    // The turn's own failure is reported first; the refused return is reported as well.
    expect(errors).toEqual([
      expect.objectContaining({ message: 'pre-step failed' }),
      expect.objectContaining({ message: 'append unavailable' }),
    ])
    expect(agent.session.events.findLast(event => event.type === 'turn/end')?.data.reason).toEqual({
      kind: 'error',
      error: { message: 'pre-step failed', code: 'UNKNOWN' },
    })
  })

  it('reports only the refused return when the turn was stopped', async () => {
    const ctx = await harness(new MockAdapter([]))
    const agent = create(ctx, 'return-refused-after-stop')
    const errors: unknown[] = []
    ctx.on('agent/error', ({ error }) => { errors.push(error) })
    const gate = gatePreStep(ctx)

    agent.followup(user('unreturnable'))
    await gate.entered
    const append = agent.session.append.bind(agent.session) as (...args: unknown[]) => never
    vi.spyOn(agent.session, 'append').mockImplementation((type, ...rest) => {
      if (type === 'agent/inbox/spliced') throw new Error('append unavailable')
      return append(type, ...rest)
    })
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    gate.release()
    await agent.whenIdle()

    expect(errors).toEqual([expect.objectContaining({ message: 'append unavailable' })])
    expect(turnEnds(agent)).toEqual(['aborted'])
  })

  it('does not wake itself for returned input: a recurring failure waits for another wake', async () => {
    const ctx = await harness(new MockAdapter([]))
    const agent = create(ctx, 'no-self-wake')
    ctx.on('agent/pre-step', () => { throw new Error('always fails') })
    const turnStarts = (): number => agent.session.events.filter(event => event.type === 'turn/start').length

    agent.followup(user('stuck'))
    await agent.whenIdle()
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(agent.status).toBe('idle')
    expect(turnStarts()).toBe(1)
    expect(texts(agent.inbox.nextTurn)).toEqual(['stuck'])

    agent.followup(user('second wake'))
    await agent.whenIdle()
    expect(turnStarts()).toBe(2)
    expect(texts(agent.inbox.nextTurn)).toEqual(['stuck', 'second wake'])
  })

  it('returns the list a claim already removed when its second removal fails', async () => {
    const ctx = await harness(new MockAdapter([]))
    const agent = create(ctx, 'claim-fails-midway')
    agent.inbox.prepend('next-step', context('context'))
    const append = agent.session.append.bind(agent.session) as (...args: unknown[]) => never
    let removals = 0
    vi.spyOn(agent.session, 'append').mockImplementation((type, data, ...rest) => {
      const splice = data as { inserted?: unknown[]; outcome?: string }
      if (type === 'agent/inbox/spliced' && splice.inserted?.length === 0 && splice.outcome === undefined) {
        removals += 1
        if (removals === 2) throw new Error('append unavailable')
      }
      return append(type, data, ...rest)
    })

    agent.followup(user('prompt'))
    await agent.whenIdle()

    expect(removals).toBe(2)
    expect(turnEnds(agent)).toEqual(['error'])
    expect(texts(agent.inbox.nextStep)).toEqual(['context'])
    expect(texts(agent.inbox.nextTurn)).toEqual(['prompt'])
  })

  it('returns steering claimed for a later step when a stop that keeps the inbox interrupts it', async () => {
    const adapter = new MockAdapter([toolCallResponse('c1', 'echo', {}), textResponse('wake ran')])
    const ctx = await harness(adapter)
    const agent = create(ctx, 'stopped-mid-turn')
    ctx.tools.register(defineContentToolFixture({
      name: 'echo', description: 'echo', parameters: {},
      async execute() {
        agent.steer(user('steering'))
        return [{ type: 'text', text: 'echoed' }]
      },
    }))
    const entered = Promise.withResolvers<undefined>()
    const released = Promise.withResolvers<undefined>()
    ctx.on('agent/pre-step', async ({ step }, next) => {
      if (step === 2) {
        entered.resolve(undefined)
        await released.promise
      }
      return next()
    })

    agent.followup(user('prompt'))
    await entered.promise
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    released.resolve(undefined)
    await agent.whenIdle()

    expect(turnEnds(agent)).toEqual(['aborted'])
    expect(admitted(agent)).toEqual(['prompt'])
    expect(texts(agent.inbox.nextStep)).toEqual(['steering'])
    expect(agent.inbox.nextTurn).toEqual([])
  })
})

describe('a claim whose step never starts, across a process exit', () => {
  /** Store a log exactly as a process that exited mid-turn left it. */
  async function storeLog(root: string, sessionId: SessionId, events: SessionEvent[]): Promise<void> {
    const ctx = await harness(new MockAdapter([]), root)
    await ctx.sessionPersistence.create({ version: SESSION_FORMAT_VERSION, id: sessionId, createdAt: 1 })
    await ctx.sessionPersistence.append(sessionId, events)
    await ctx.fiber.dispose()
  }

  async function storageRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'neo-unopened-claim-'))
    dirs.push(root)
    return root
  }

  it.each([false, true])('restores the claim once before agent/created (already returned: %s)', async (alreadyReturned) => {
    const sessionId = SessionId('interrupted-claim')
    const root = await storageRoot()
    const lost = user('lost to the exit')
    const lostContext = context('context lost to the exit')
    const later = user('queued later')
    const stored: SessionEvent[] = [
      { type: 'agent/inbox/spliced', seq: 0, time: 1, data: { target: 'next-step', start: 0, inserted: [lostContext] } },
      { type: 'agent/inbox/spliced', seq: 1, time: 2, data: { target: 'next-turn', start: 0, inserted: [lost] } },
      { type: 'turn/start', seq: 2, time: 3, data: { turn: 1 } },
      { type: 'agent/inbox/spliced', seq: 3, time: 4, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
      { type: 'agent/inbox/spliced', seq: 4, time: 5, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { type: 'agent/inbox/spliced', seq: 5, time: 6, data: { target: 'next-turn', start: 0, inserted: [later] } },
    ]
    if (alreadyReturned) {
      // The first process returned the claim and exited before it recorded `turn/end`.
      stored.push(
        { type: 'agent/inbox/spliced', seq: 6, time: 7, data: { target: 'next-step', start: 0, inserted: [lostContext] } },
        { type: 'agent/inbox/spliced', seq: 7, time: 8, data: { target: 'next-turn', start: 0, inserted: [lost] } },
      )
    }
    await storeLog(root, sessionId, stored)

    const adapter = new MockAdapter([textResponse('ran lost'), textResponse('ran later'), textResponse('ran wake')])
    const ctx = await harness(adapter, root)
    const atCreated: string[][] = []
    ctx.on('agent/created', ({ agent }) => {
      atCreated.push(texts(agent.inbox.nextStep), texts(agent.inbox.nextTurn))
    })
    const handle = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'mock', model: 'mock' } })
    const { agent } = handle

    expect(atCreated).toEqual([['context lost to the exit'], ['lost to the exit', 'queued later']])
    expect(agent.status).toBe('idle')
    expect(turnEnds(agent)).toEqual(['interrupted'])
    expect(agent.session.events.filter(event =>
      event.type === 'agent/inbox/spliced' && event.data.inserted.some(message => message.id === lost.id))).toHaveLength(2)

    agent.followup(user('wake'))
    await agent.whenIdle()
    expect(admitted(agent)).toEqual(['context lost to the exit', 'lost to the exit', 'queued later', 'wake'])
    await handle.dispose()
    await ctx.fiber.dispose()
  })

  /** Resume a stored log and read the queue the lifecycle published. */
  async function resumedQueue(events: SessionEvent[]): Promise<{ nextStep: string[]; nextTurn: string[]; insertions: number }> {
    const sessionId = SessionId('folded-log')
    const root = await storageRoot()
    await storeLog(root, sessionId, events)
    const ctx = await harness(new MockAdapter([]), root)
    const handle = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'mock', model: 'mock' } })
    const { inbox, session } = handle.agent
    const queue = {
      nextStep: texts(inbox.nextStep),
      nextTurn: texts(inbox.nextTurn),
      insertions: session.events.filter(event =>
        event.type === 'agent/inbox/spliced' && event.data.inserted.length > 0).length,
    }
    await handle.dispose()
    await ctx.fiber.dispose()
    return queue
  }

  it('stores the repair and the restored claim, so a second exit does not duplicate it', async () => {
    const sessionId = SessionId('restored-then-exited')
    const root = await storageRoot()
    const lost = user('lost to the first exit')
    await storeLog(root, sessionId, [
      { type: 'agent/inbox/spliced', seq: 0, time: 1, data: { target: 'next-turn', start: 0, inserted: [lost] } },
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } },
      { type: 'agent/inbox/spliced', seq: 2, time: 3, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
    ])
    const ctx = await harness(new MockAdapter([]), root)
    const handle = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: { provider: 'mock', model: 'mock' } })
    await ctx.sessions.flush(handle.agent.session)

    const stored = await ctx.sessionPersistence.load(sessionId)
    expect(stored.events.slice(3)).toMatchObject([
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
      { type: 'session/end-seed' },
      { type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [{ id: lost.id }] } },
    ])

    // The same stored log, resumed by a process that never saw the first restore.
    const queue = await resumedQueue([...stored.events])
    expect(queue).toEqual({ nextStep: [], nextTurn: ['lost to the first exit'], insertions: 2 })
    await handle.dispose()
    await ctx.fiber.dispose()
  })

  it('does not restore a claim whose step started before the exit', async () => {
    const claimed = user('admitted before the exit')
    const queue = await resumedQueue([
      { type: 'agent/inbox/spliced', seq: 0, time: 1, data: { target: 'next-turn', start: 0, inserted: [claimed] } },
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } },
      { type: 'agent/inbox/spliced', seq: 2, time: 3, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { type: 'step/start', seq: 3, time: 4, data: { turn: 1, step: 1 } },
      { type: 'user/message', seq: 4, time: 5, data: claimed, surfaceOp: 'append' },
    ])

    expect(queue).toEqual({ nextStep: [], nextTurn: [], insertions: 1 })
  })

  it('does not restore a claim that a closed turn left behind', async () => {
    // A turn the loop itself closed already decided the fate of its claim; an
    // interrupted turn after it claimed nothing.
    const dropped = user('dropped by a stopped turn')
    const queue = await resumedQueue([
      { type: 'agent/inbox/spliced', seq: 0, time: 1, data: { target: 'next-turn', start: 0, inserted: [dropped] } },
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } },
      { type: 'agent/inbox/spliced', seq: 2, time: 3, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } },
      { type: 'turn/start', seq: 4, time: 5, data: { turn: 2 } },
    ])

    expect(queue).toEqual({ nextStep: [], nextTurn: [], insertions: 1 })
  })

  it('restores only the claim: a message the user canceled stays removed', async () => {
    const claimed = user('claimed')
    const canceled = user('canceled by the user')
    const kept = user('still queued')
    const queue = await resumedQueue([
      { type: 'agent/inbox/spliced', seq: 0, time: 1, data: { target: 'next-turn', start: 0, inserted: [claimed, canceled, kept] } },
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } },
      { type: 'agent/inbox/spliced', seq: 2, time: 3, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { type: 'agent/inbox/spliced', seq: 3, time: 4, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
    ])

    expect(queue).toEqual({ nextStep: [], nextTurn: ['claimed', 'still queued'], insertions: 2 })
  })

  it('does not restore a returned claim that the user then canceled', async () => {
    const claimed = user('returned, then canceled')
    const queue = await resumedQueue([
      { type: 'agent/inbox/spliced', seq: 0, time: 1, data: { target: 'next-turn', start: 0, inserted: [claimed] } },
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } },
      { type: 'agent/inbox/spliced', seq: 2, time: 3, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'interrupted' } } },
      { type: 'agent/inbox/spliced', seq: 4, time: 5, data: { target: 'next-turn', start: 0, inserted: [claimed] } },
      { type: 'agent/inbox/spliced', seq: 5, time: 6, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [], outcome: 'canceled' } },
    ])

    expect(queue).toEqual({ nextStep: [], nextTurn: [], insertions: 2 })
  })

  it('does not carry the interrupted claim of a parent into a fork', async () => {
    const claimed = user('claimed by the parent')
    const ctx = await harness(new MockAdapter([]))
    const handle = await ctx.agents.create({
      sessionId: SessionId('fork-of-interrupted'),
      agentOptions: { provider: 'mock', model: 'mock' },
      // The fork boundary marks the seed as the parent's history, which the inbox does not project.
      meta: { parentSession: SessionId('interrupted-parent'), seedLength: 4 },
      seed: [
        { type: 'agent/inbox/spliced', seq: 0, time: 1, data: { target: 'next-turn', start: 0, inserted: [claimed] } },
        { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } },
        { type: 'agent/inbox/spliced', seq: 2, time: 3, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
        { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'interrupted' } } },
      ],
    })

    expect(handle.agent.session.header.seedLength).toBe(4)
    expect(handle.agent.inbox.hasPending).toBe(false)
    expect(handle.agent.session.events.slice(4).some(event => event.type === 'agent/inbox/spliced')).toBe(false)
    await handle.dispose()
  })

  /** Open a session over its own stored history, without a persistence backend. */
  async function reopen(ctx: Context, id: string, seed: SessionEvent[]): Promise<Agent> {
    return (await ctx.agents.create({
      sessionId: SessionId(id), agentOptions: { provider: 'mock', model: 'mock' }, seed,
    })).agent
  }

  it('restores only the most recent turn\'s claim after two interrupted turns', async () => {
    const ctx = await harness(new MockAdapter([]))
    const [older, newer] = [user('older claim'), user('newer claim')]
    const agent = await reopen(ctx, 'two-interrupted-turns', [
      { type: 'agent/inbox/spliced', seq: 0, time: 1, data: { target: 'next-turn', start: 0, inserted: [older] } },
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } },
      { type: 'agent/inbox/spliced', seq: 2, time: 3, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'interrupted' } } },
      { type: 'agent/inbox/spliced', seq: 4, time: 5, data: { target: 'next-turn', start: 0, inserted: [newer] } },
      { type: 'turn/start', seq: 5, time: 6, data: { turn: 2 } },
      { type: 'agent/inbox/spliced', seq: 6, time: 7, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { type: 'turn/end', seq: 7, time: 8, data: { turn: 2, reason: { kind: 'interrupted' } } },
    ])

    expect(texts(agent.inbox.nextTurn)).toEqual(['newer claim'])
    expect(agent.inbox.nextStep).toEqual([])
  })

  it('restores only the list an exit left unreturned', async () => {
    const ctx = await harness(new MockAdapter([]))
    const [steering, prompt] = [context('steering'), user('prompt')]
    const agent = await reopen(ctx, 'partly-returned', [
      { type: 'agent/inbox/spliced', seq: 0, time: 1, data: { target: 'next-step', start: 0, inserted: [steering] } },
      { type: 'agent/inbox/spliced', seq: 1, time: 2, data: { target: 'next-turn', start: 0, inserted: [prompt] } },
      { type: 'turn/start', seq: 2, time: 3, data: { turn: 1 } },
      { type: 'agent/inbox/spliced', seq: 3, time: 4, data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] } },
      { type: 'agent/inbox/spliced', seq: 4, time: 5, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      // The exit came after the loop returned next-step and before it returned next-turn.
      { type: 'agent/inbox/spliced', seq: 5, time: 6, data: { target: 'next-step', start: 0, inserted: [steering] } },
      { type: 'turn/end', seq: 6, time: 7, data: { turn: 1, reason: { kind: 'interrupted' } } },
    ])

    expect(texts(agent.inbox.nextStep)).toEqual(['steering'])
    expect(texts(agent.inbox.nextTurn)).toEqual(['prompt'])
  })

  it('opens the session and logs the cause when the restore is refused', async () => {
    const ctx = await harness(new MockAdapter([]))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const prompt = user('unrestorable')
    ctx.on('session/created', (session) => {
      const append = session.append.bind(session) as (...args: unknown[]) => never
      vi.spyOn(session, 'append').mockImplementation((type, ...rest) => {
        if (type === 'agent/inbox/spliced') throw new Error('append unavailable')
        return append(type, ...rest)
      })
    })

    const agent = await reopen(ctx, 'restore-refused', [
      { type: 'agent/inbox/spliced', seq: 0, time: 1, data: { target: 'next-turn', start: 0, inserted: [prompt] } },
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 1 } },
      { type: 'agent/inbox/spliced', seq: 2, time: 3, data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 1, reason: { kind: 'interrupted' } } },
    ])

    expect(ctx.agents.get(agent.id)).toBe(agent)
    expect(agent.inbox.hasPending).toBe(false)
    expect(warn).toHaveBeenCalledWith(
      'agent "restore-refused": could not restore the input an interrupted turn had claimed: append unavailable',
    )
  })

  it('records no return for a session that holds no interrupted claim', async () => {
    const root = await storageRoot()
    const first = await harness(new MockAdapter([textResponse('answer')]), root)
    const original = (await first.agents.create({
      sessionId: SessionId('nothing-to-restore'), agentOptions: { provider: 'mock', model: 'mock' },
    })).agent
    original.followup(user('question'))
    await original.whenIdle()
    await first.sessions.flush(original.session)
    const before = original.session.events.filter(event => event.type === 'agent/inbox/spliced').length
    await first.fiber.dispose()

    const ctx = await harness(new MockAdapter([]), root)
    const handle = await ctx.agents.resume({ resumeSessionId: SessionId('nothing-to-restore') })
    // The first lifecycle's disposal recorded nothing either: its inbox was already empty.
    expect(handle.agent.session.events.filter(event => event.type === 'agent/inbox/spliced')).toHaveLength(before)
    expect(handle.agent.inbox.hasPending).toBe(false)
    await handle.dispose()
    await ctx.fiber.dispose()
  })
})
