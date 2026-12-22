/**
 * Bounded per-session write batching for the shared persistence coordinator.
 * @module @neo/session-persistence/write-behind
 */

import type { SessionEvent } from '@neo/session'

/** Dependencies and scheduling policy for one live session's write controller. */
export interface SessionWriteBehindOptions {
  /** Maximum intentional batching wait after an idle queue receives work. */
  readonly maxDelayMs: number
  /** Persist one stable ordered prefix; resolves only after backend durability. */
  readonly write: (events: readonly SessionEvent[]) => Promise<void>
  /** Observe a detached background write failure without rejecting the producer. */
  readonly reportBackgroundFailure: (error: unknown) => void
  /**
   * Consecutive failures of one retained batch before durability is suspended
   * for the session (default {@link DEFAULT_MAX_WRITE_ATTEMPTS}).
   */
  readonly maxWriteAttempts?: number
  /**
   * Observe the one-time suspension of durability: the retained batch can never
   * land (later seqs must stay contiguous behind it), so it and every later
   * event are dropped instead of failing each request boundary forever.
   */
  readonly reportSuspended: (error: unknown, droppedEvents: number) => void
}

/** Identical failures tolerated before a session's durability is suspended. */
export const DEFAULT_MAX_WRITE_ATTEMPTS = 5

/**
 * Owns one live session's pending events, fixed batching deadline, active write,
 * failure retention, and explicit quiescence barrier.
 */
export class SessionWriteBehind {
  private pending: SessionEvent[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  private active: Promise<void> | undefined
  private barrier: Promise<void> | undefined
  private deadlineExpired = false
  private automaticPaused = false
  private attempts = 0
  private _suspended = false
  private _suspensionCause: unknown

  /**
   * @param options - fixed scheduling policy and durable batch sink.
   */
  constructor(private readonly options: SessionWriteBehindOptions) {}

  /** Whether this controller owns queued events or an active durable write. */
  get hasWork(): boolean {
    return this.pending.length > 0 || this.active !== undefined
  }

  /** Whether durability was suspended after a batch failed repeatedly; events are dropped from then on. */
  get suspended(): boolean {
    return this._suspended
  }

  /** The repeated write failure that suspended durability, when it did. */
  get suspensionCause(): unknown {
    return this._suspensionCause
  }

  /**
   * Queue one event for persistence and start a fixed deadline when the
   * automatic path is idle. A deeply frozen, append-only live event is retained
   * by reference; any other event is defensively deep-copied.
   * @param event - frozen live event to retain, or any event to copy.
   */
  enqueue(event: SessionEvent): void {
    if (this._suspended) return
    const wasEmpty = this.pending.length === 0
    // Live events arrive deeply frozen from Session.append and the log is
    // append-only, so a frozen event never mutates under us: retaining the
    // reference is safe and skips a deep clone on every event (every chunk and
    // every large tool result). A non-frozen event still gets a defensive copy.
    this.pending.push(Object.isFrozen(event) ? event : structuredClone(event))
    if (this.barrier !== undefined) return
    if (this.automaticPaused) {
      this.automaticPaused = false
      this.deadlineExpired = false
      this.armTimer()
    } else if (wasEmpty) {
      this.armTimer()
    }
  }

  /**
   * Cancel the batching wait and durably drain through a quiescent point.
   * Concurrent callers join the same barrier.
   * @returns a promise that rejects if the barrier's durable retry fails.
   */
  flush(): Promise<void> {
    if (this._suspended) return Promise.resolve()
    if (this.barrier !== undefined) return this.barrier
    this.cancelTimer()
    this.deadlineExpired = false
    this.automaticPaused = false
    const barrier = Promise.withResolvers<void>()
    this.barrier = barrier.promise
    void this.drainBarrier(barrier.resolve, barrier.reject)
    return barrier.promise
  }

  /** Cancel the current automatic deadline without draining retained work. */
  cancelAutomaticWait(): void {
    this.cancelTimer()
    this.deadlineExpired = false
  }

  /** Start the one fixed window for the current pending prefix. */
  private armTimer(): void {
    this.timer = setTimeout(() => { this.onDeadline() }, this.options.maxDelayMs)
  }

  /** Cancel any pending automatic deadline. */
  private cancelTimer(): void {
    if (this.timer === undefined) return
    clearTimeout(this.timer)
    this.timer = undefined
  }

  /** Start a background write now, or remember that an active write used the budget. */
  private onDeadline(): void {
    this.timer = undefined
    if (this.active !== undefined) {
      this.deadlineExpired = true
      return
    }
    this.startBackground()
  }

  /** Start one detached write whose failure is reported and retained. */
  private startBackground(): void {
    const active = this.startWrite(true)
    void active.then(() => { this.continueAutomatic() }, () => {})
  }

  /** Continue immediately after an over-budget active write, otherwise keep its timer. */
  private continueAutomatic(): void {
    if (this.barrier !== undefined || this.pending.length === 0) return
    if (this.deadlineExpired) {
      this.deadlineExpired = false
      this.startBackground()
    }
  }

  /** Await overlapping work, drain to quiescence, and settle the shared barrier. */
  private async drainBarrier(resolve: () => void, reject: (reason?: unknown) => void): Promise<void> {
    try {
      const overlapping = this.active
      if (overlapping !== undefined) {
        await Promise.allSettled([overlapping])
        this.automaticPaused = false
      }
      while (this.pending.length > 0) await this.startWrite(false)
    } catch (error: unknown) {
      this.barrier = undefined
      reject(error)
      return
    }
    // Close admission to this barrier in the same job that observes the empty
    // queue, before resolving callers. A later enqueue therefore starts its own
    // automatic window instead of being stranded behind a settled barrier.
    this.barrier = undefined
    resolve()
  }

  /** Start one stable pending prefix, retaining it in order if durability fails. */
  private startWrite(background: boolean): Promise<void> {
    const batch = this.pending.splice(0)
    this.cancelTimer()
    this.deadlineExpired = false
    const operation = Promise.resolve().then(() => this.options.write(batch))
    const active = operation
      .then(() => { this.attempts = 0 })
      .catch((error: unknown) => {
        this.attempts += 1
        if (this.attempts >= (this.options.maxWriteAttempts ?? DEFAULT_MAX_WRITE_ATTEMPTS)) {
          this.suspend(batch.length + this.pending.length, error)
          return
        }
        this.pending = batch.concat(this.pending)
        this.cancelTimer()
        this.deadlineExpired = false
        this.automaticPaused = true
        if (background) this.options.reportBackgroundFailure(error)
        throw error
      })
      .finally(() => {
        this.active = undefined
      })
    this.active = active
    return active
  }

  /** Give up on durability for this session: drop retained work and stop admitting events. */
  private suspend(droppedEvents: number, error: unknown): void {
    this._suspended = true
    this._suspensionCause = error
    this.pending = []
    this.cancelTimer()
    this.deadlineExpired = false
    this.automaticPaused = false
    this.options.reportSuspended(error, droppedEvents)
  }
}
