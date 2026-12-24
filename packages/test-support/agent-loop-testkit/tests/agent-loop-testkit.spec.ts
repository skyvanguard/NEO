import { describe, expect, it } from 'vitest'
import { Context } from '@neo/cordis'
import AgentLoop from '@neo/agent-loop'
import { renderPrompt } from '@neo/system-prompt'
import { mountAgentLoopTestDependencies } from '../src/index.ts'

describe('@neo/agent-loop-testkit', () => {
  it('mounts a configurable prerequisite spine that can activate AgentLoop', async () => {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx, {
      systemPrompt: { persona: 'Test persona.' },
      tools: { mode: 'native' },
    })

    expect(renderPrompt(await ctx.systemPrompt.assemble())).toContain('Test persona.')
    await expect(ctx.plugin(AgentLoop, { agents: [] })).resolves.toBeDefined()

    await ctx.fiber.dispose()
  })
})
