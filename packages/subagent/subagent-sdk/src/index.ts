/**
 * Out-of-process SDK subagent backend. Each child is a complete NEO
 * runtime in its own process — own `cordis.yml`-decided composition,
 * session, model route, and tools — driven over stdio JSON-RPC through the
 * TypeScript SDK client, so it shares no Cordis context and advertises no
 * parent-enforced start capabilities; the ONE thing it reads off
 * `request.parent` is the session's workspace cwd. This plugin uses named
 * exports only; a default would hide its loader metadata (see
 * `docs/postmortem/0001-acp-default-export-drops-inject.md`).
 * @module @neo/subagent-sdk
 */

import type { Context } from '@neo/cordis'
import z from '@neo/schemastery'
import type { SubagentCapabilities, SubagentProvider, SubagentStartRequest } from '@neo/subagent'
import { assertPositiveFinite, NO_START_CAPABILITIES, resolveChildCwd, validateConfiguredCwd } from '@neo/subagent'
import {
  DEFAULT_DISPOSE_EOF_GRACE_MS,
  DEFAULT_DISPOSE_GRACE_MS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  startSdkRun,
  type SdkRunSpec,
} from './run.ts'

export const name = 'subagent-sdk'
export const inject = ['subagents']

/**
 * The registry names of a row that states none: `neo-sdk`, and `dsh-sdk`, the
 * default before the NEO rename, so a consumer row written against `dsh-sdk`
 * keeps its provider.
 */
const DEFAULT_PROVIDER_NAMES = ['neo-sdk', 'dsh-sdk'] as const

/**
 * Key of the function that withdraws a provider from a default name. It is a
 * registered symbol so a row loaded from another copy of this module (a
 * reload) still finds it.
 */
const kWithdraw: unique symbol = Symbol.for('@neo/subagent-sdk.withdraw')

/** A provider that may hold its name only as its row's default; see {@link kWithdraw}. */
interface WithdrawableProvider extends SubagentProvider {
  /**
   * Set while the provider holds a default name, one its row did not state.
   * A row that states the name calls it to take the name over; it does
   * nothing when the name is the last one its row holds.
   */
  [kWithdraw]?: () => void
}

/** Config: how to spawn and drive the child SDK runtime process. */
export interface Config {
  /**
   * Provider name on `ctx.subagents`. A row that states one registers under
   * exactly that name. A row that states none registers under `neo-sdk` and
   * under the pre-rename default `dsh-sdk`, each only while no other provider
   * holds it, and gives one of the two up to a row that states it.
   */
  providerName?: string
  /** The executable to spawn for each run (the child runtime bin or packaged exe). */
  command: string
  /** Arguments passed to {@link command} (typically the child's `cordis.yml` path). */
  args: string[]
  /**
   * Working directory override for the child process and its SDK session
   * workspace. Must be non-empty; a relative path resolves against the
   * harness launch directory at load, and the result must be an existing
   * directory. When omitted, each child inherits its delegating parent
   * session's cwd — and starting one from a parent session that has no cwd
   * fails.
   */
  cwd?: string
  /** Provider route the child runtime initializes with (default `neo-default-route`). */
  provider: string
  /** Model the child runtime initializes with (default `neo-default-model`). */
  model: string
  /** Optional per-request output-token cap for the child runtime. */
  maxTokens?: number
  /**
   * Extra environment variables for the child process — e.g. the child
   * runtime's own `LLM_API_KEY`, or `NEO_CORDIS_CONFIG` naming its
   * config. Forwarded on top of a credential-scrubbed copy of the parent
   * env, so an explicit key here reaches the child while ambient secrets do
   * not leak implicitly.
   */
  env: Record<string, string>
  /** Bound (ms) on the protocol `shutdown` exchange during dispose. */
  shutdownTimeoutMs?: number
  /**
   * Grace period (ms) for the child's EOF-driven quiesce on dispose — its
   * window to flush persistence and tear down its own nested subprocesses
   * before the parent escalates to a signal.
   */
  disposeEofGraceMs?: number
  /** Termination confirmation window (ms), including forced exit on every platform. */
  disposeGraceMs?: number
}

export const Config: z<Config> = z.object({
  // No schema default: whether the row stated a name decides how it registers.
  providerName: z.string(),
  command: z.string().required(),
  args: z.array(z.string()).default([]),
  cwd: z.string(),
  provider: z.string().default('neo-default-route'),
  model: z.string().default('neo-default-model'),
  maxTokens: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER),
  env: z.dict(z.string()).default({}),
  shutdownTimeoutMs: z.number().default(DEFAULT_SHUTDOWN_TIMEOUT_MS),
  disposeEofGraceMs: z.number().default(DEFAULT_DISPOSE_EOF_GRACE_MS),
  disposeGraceMs: z.number().default(DEFAULT_DISPOSE_GRACE_MS),
})

/** The shape after schemastery applied the defaults (`providerName`, `cwd` and `maxTokens` have none). */
type ResolvedConfig = Required<Omit<Config, 'providerName' | 'cwd' | 'maxTokens'>>
  & Pick<Config, 'providerName' | 'cwd' | 'maxTokens'>

/**
 * The SDK provider. Advertises NO start-time capabilities: an out-of-process
 * child cannot honor `outputSchema`/`maxDepth`/`toolFilter`/`persona` (the
 * service rejects a request needing any of them before `start` runs).
 */
class SdkSubagentProvider implements WithdrawableProvider {
  // Declared first: a computed member after a semicolon-less initializer parses as an index.
  [kWithdraw]?: () => void
  readonly capabilities: SubagentCapabilities = NO_START_CAPABILITIES
  // Context contract: an out-of-process SDK child starts fresh — no parent conversation crosses the process boundary.
  readonly inheritsParentContext = false

  constructor(readonly name: string, private readonly ctx: Context, private readonly config: ResolvedConfig) {}

  start(request: SubagentStartRequest) {
    const spec: SdkRunSpec = {
      command: this.config.command,
      args: this.config.args,
      cwd: resolveChildCwd('subagent-sdk', this.config.cwd, request.parent.session.header.cwd),
      provider: this.config.provider,
      model: this.config.model,
      ...this.config.maxTokens === undefined ? {} : { maxTokens: this.config.maxTokens },
      env: this.config.env,
      shutdownTimeoutMs: this.config.shutdownTimeoutMs,
      disposeEofGraceMs: this.config.disposeEofGraceMs,
      disposeGraceMs: this.config.disposeGraceMs,
      onError: (error, stopReason) => {
        // The seam forbids `result` rejecting, so a child-level failure is
        // flattened to a stop reason — preserve it here rather than losing it.
        this.ctx.logger.warn(`subagent-sdk "${this.name}": child run failed (${stopReason}): ${error.message}`)
      },
    }
    return startSdkRun(request, spec)
  }
}

export function apply(ctx: Context, config: Config): void {
  // schemastery (Config) has already filled every defaulted field.
  const resolved = config as ResolvedConfig
  assertPositiveFinite('subagent-sdk', 'shutdownTimeoutMs', resolved.shutdownTimeoutMs)
  assertPositiveFinite('subagent-sdk', 'disposeEofGraceMs', resolved.disposeEofGraceMs)
  assertPositiveFinite('subagent-sdk', 'disposeGraceMs', resolved.disposeGraceMs)
  if (resolved.maxTokens !== undefined && (!Number.isSafeInteger(resolved.maxTokens) || resolved.maxTokens <= 0)) {
    throw new TypeError('subagent-sdk maxTokens must be a positive safe integer')
  }
  // Interpret a relative configured cwd against the harness launch directory
  // ONCE, at load, and fail a misconfigured directory here — not per start.
  const configuredCwd = validateConfiguredCwd('subagent-sdk', resolved.cwd)
  const validated: ResolvedConfig = configuredCwd === undefined
    ? resolved
    : { ...resolved, cwd: configuredCwd }
  if (validated.providerName === undefined) registerUnderDefaultNames(ctx, validated)
  else registerUnderStatedName(ctx, validated.providerName, validated)
}

/**
 * Register a row under the name it states. The row that states a name owns
 * it: a provider that holds it only as another row's default is withdrawn
 * first. Any other holder stays, and the registry reports the duplicate.
 */
function registerUnderStatedName(ctx: Context, providerName: string, config: ResolvedConfig): void {
  const holder: WithdrawableProvider | undefined = ctx.subagents.getProvider(providerName)
  holder?.[kWithdraw]?.()
  ctx.subagents.registerProvider(new SdkSubagentProvider(providerName, ctx, config))
}

/**
 * Register a row that states no name under each default name still free. The
 * row keeps at least one: with none free it claims the first, for the
 * registry's own duplicate error, and its last name is never withdrawn.
 */
function registerUnderDefaultNames(ctx: Context, config: ResolvedConfig): void {
  const free = DEFAULT_PROVIDER_NAMES.filter(candidate => ctx.subagents.getProvider(candidate) === undefined)
  const held = new Set<string>()
  for (const providerName of free.length === 0 ? [DEFAULT_PROVIDER_NAMES[0]] : free) {
    const provider = new SdkSubagentProvider(providerName, ctx, config)
    const unregister = ctx.subagents.registerProvider(provider)
    held.add(providerName)
    provider[kWithdraw] = () => {
      if (held.size > 1 && held.delete(providerName)) unregister()
    }
  }
}
