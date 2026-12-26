import { describe, expect, it } from 'vitest'
import { assertServiceable, Config } from '../src/config.ts'

/** Validate one hand-declared route, with the caller's fields layered onto it. */
const routeWith = (profile: Record<string, unknown>): (() => unknown) =>
  () => Config({
    providers: {
      'acme-gateway': {
        api: 'openai-completions',
        baseURL: 'https://acme.test',
        models: [{ id: 'm' }],
        ...profile,
      },
    },
  })

/** Validate that route with the caller's fields on its single model entry. */
const configWith = (model: Record<string, unknown>): (() => unknown) =>
  routeWith({ models: [{ id: 'm', ...model }] })

describe('reasoning schema boundary', () => {
  it('rejects a level pi-ai does not know at the write that produced it', () => {
    expect(configWith({ reasoningEfforts: { ultra: 'x' } })).toThrow(/"off"/)
    expect(configWith({ reasoningEfforts: { high: 42 } })).toThrow()
  })

  it('keeps false distinguishable from an absent declaration', () => {
    type Materialized = { providers: Record<string, { models?: { reasoningEfforts?: unknown }[] }> }
    const withFalse = configWith({ reasoningEfforts: false })() as Materialized
    expect(withFalse.providers['acme-gateway']?.models?.[0]?.reasoningEfforts).toBe(false)
    const absent = configWith({})() as Materialized
    expect(absent.providers['acme-gateway']?.models?.[0]?.reasoningEfforts).toBeUndefined()
  })

  it('rejects a thinking format outside the offered set', () => {
    expect(configWith({ compat: { thinkingFormat: 'quantum' } })).toThrow(/expected/)
  })
})

describe('modality schema boundary', () => {
  it('rejects a modality pi-ai does not know, at either level', () => {
    expect(configWith({ input: ['audio'] })).toThrow(/expected/)
    expect(routeWith({ defaultInput: ['text', 'audio'] })).toThrow(/expected/)
  })

  it('refuses a route whose models could accept nothing', () => {
    // The pair the settings seam runs: the schema accepts the empty list as
    // well-typed, and the namespace validator is what refuses it. Asserting
    // only the schema would report this route as writable.
    expect(routeWith({ defaultInput: [] })).not.toThrow()
    expect(() => { assertServiceable(routeWith({ defaultInput: [] })() as Config) })
      .toThrow(/defaultInput must name at least one modality/)
  })

  type Materialized = {
    providers: Record<string, { defaultInput?: unknown; models?: { input?: unknown }[] }>
  }

  it('materializes an absent entry list as empty and an absent route list as text', () => {
    // The empty-list inheritance rule exists because of exactly this: an entry
    // that declares nothing reaches resolution as `[]`, not as `undefined`.
    const absent = configWith({})() as Materialized
    expect(absent.providers['acme-gateway']?.models?.[0]?.input).toEqual([])
    expect(absent.providers['acme-gateway']?.defaultInput).toEqual(['text'])
  })
})

describe('video schema boundary', () => {
  type Materialized = {
    providers: Record<string, { videoInputMaxBytes?: unknown; defaultInput?: unknown; models?: { input?: unknown }[] }>
  }

  it('accepts video at either level, beside the route\u2019s size limit', () => {
    const route = (routeWith({
      videoInputMaxBytes: 1_048_576,
      defaultInput: ['text', 'video'],
      models: [{ id: 'm', input: ['text', 'image', 'video'] }],
    })() as Materialized).providers['acme-gateway']
    expect(route?.videoInputMaxBytes).toBe(1_048_576)
    expect(route?.defaultInput).toEqual(['text', 'video'])
    expect(route?.models?.[0]?.input).toEqual(['text', 'image', 'video'])
  })

  it('gives the size limit no default', () => {
    const route = (routeWith({})() as Materialized).providers['acme-gateway']
    expect(route).toBeDefined()
    expect(route?.videoInputMaxBytes).toBeUndefined()
  })

  it('rejects a size limit that is not a positive integer', () => {
    expect(routeWith({ videoInputMaxBytes: 0 })).toThrow(/expected/)
    expect(routeWith({ videoInputMaxBytes: -1 })).toThrow(/expected/)
    expect(routeWith({ videoInputMaxBytes: 1.5 })).toThrow(/expected/)
    expect(routeWith({ videoInputMaxBytes: '1048576' })).toThrow(/expected/)
  })

  it('refuses, where it is written, a video declaration the adapter could not send', () => {
    // The schema accepts each of these as well-typed; the namespace validator
    // is what refuses them, naming the route and the model.
    const serviceable = (profile: Record<string, unknown>): (() => void) =>
      () => { assertServiceable(routeWith(profile)() as Config) }

    expect(serviceable({ models: [{ id: 'm', input: ['text', 'video'] }] })).toThrow(
      'llm-pi-ai: provider "acme-gateway" model "m" declares video input, so the route must set'
      + ' videoInputMaxBytes, the largest video file in bytes it sends; the limit has no default because it'
      + ' belongs to the endpoint',
    )
    expect(serviceable({
      api: 'anthropic-messages',
      videoInputMaxBytes: 1_048_576,
      models: [{ id: 'm', input: ['text', 'video'] }],
    })).toThrow(
      'llm-pi-ai: provider "acme-gateway" model "m" declares video input, but its api is "anthropic-messages";'
      + ' this adapter sends video on openai-completions only',
    )
    expect(serviceable({ videoInputMaxBytes: 1_048_576, models: [{ id: 'm', input: ['text', 'video'] }] }))
      .not.toThrow()
    // A limit past what one request body can hold is well-typed too, and refused the same way.
    expect(serviceable({ videoInputMaxBytes: 268_435_457 })).toThrow(/videoInputMaxBytes must be at most 268435456/)
  })
})
