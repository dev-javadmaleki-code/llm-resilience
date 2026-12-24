/**
 * Circuit breaker: stops hammering a failing provider so it can recover.
 *
 * State machine:
 *
 * - **closed** — requests flow. After `failureThreshold` *consecutive*
 *   filtered failures the breaker opens.
 * - **open** — requests are rejected until `cooldownMs` elapse. The
 *   transition to half-open is lazy: it happens on the next `canExecute()`.
 * - **half-open** — up to `halfOpenMax` probe requests are admitted. One
 *   success closes the breaker (and resets the consecutive-failure counter);
 *   one failure re-opens it with a fresh cooldown.
 */

/** Observable breaker state. */
export type CircuitState = 'closed' | 'open' | 'half-open'

/** Constructor options for {@link CircuitBreaker}. All fields optional. */
export interface CircuitBreakerOptions {
  /** Consecutive filtered failures required to open. Default `5`. */
  failureThreshold?: number
  /** How long the breaker stays open, in milliseconds. Default `10_000`. */
  cooldownMs?: number
  /** Concurrent probes admitted while half-open. Default `1`. */
  halfOpenMax?: number
  /**
   * Counts a failure only when this predicate returns true. Defaults to
   * counting every failure.
   */
  failureFilter?: (err: unknown) => boolean
  /** Injectable clock (milliseconds). Defaults to `Date.now`. */
  now?: () => number
}

/** Metrics snapshot for observability. */
export interface CircuitBreakerMetrics {
  /**
   * Consecutive failures counted in the current closed period. Resets on
   * success and on every close transition.
   */
  failures: number
  /** Total successful outcomes ever recorded. */
  successes: number
  /** Current state. */
  state: CircuitState
  /** Timestamp (ms) of the last state transition, or of construction. */
  lastStateChangeAt: number
}

export class CircuitBreaker {
  private readonly failureThreshold: number
  private readonly cooldownMs: number
  private readonly halfOpenMax: number
  private readonly failureFilter: (err: unknown) => boolean
  private readonly now: () => number

  private circuitState: CircuitState = 'closed'
  private consecutiveFailures = 0
  private totalSuccesses = 0
  private openedAt = 0
  private lastStateChangeAt: number
  private probesInFlight = 0

  constructor(opts: CircuitBreakerOptions = {}) {
    const failureThreshold = opts.failureThreshold ?? 5
    const cooldownMs = opts.cooldownMs ?? 10_000
    const halfOpenMax = opts.halfOpenMax ?? 1
    if (!Number.isInteger(failureThreshold) || failureThreshold < 1) {
      throw new TypeError(`failureThreshold must be an integer >= 1, received ${failureThreshold}`)
    }
    if (!Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new TypeError(`cooldownMs must be a finite number >= 0, received ${cooldownMs}`)
    }
    if (!Number.isInteger(halfOpenMax) || halfOpenMax < 1) {
      throw new TypeError(`halfOpenMax must be an integer >= 1, received ${halfOpenMax}`)
    }
    this.failureThreshold = failureThreshold
    this.cooldownMs = cooldownMs
    this.halfOpenMax = halfOpenMax
    this.failureFilter = opts.failureFilter ?? (() => true)
    this.now = opts.now ?? Date.now
    this.lastStateChangeAt = this.now()
  }

  /** Current state. */
  get state(): CircuitState {
    return this.circuitState
  }

  /** Metrics snapshot. */
  get metrics(): CircuitBreakerMetrics {
    return {
      failures: this.consecutiveFailures,
      successes: this.totalSuccesses,
      state: this.circuitState,
      lastStateChangeAt: this.lastStateChangeAt,
    }
  }

  /**
   * Whether a request may run. `false` while open (cooldown pending) or while
   * half-open with all probe slots taken. Callers must report the outcome via
   * `recordSuccess` / `recordFailure`.
   */
  canExecute(): boolean {
    if (this.circuitState === 'closed') return true
    if (this.circuitState === 'open') {
      if (this.now() - this.openedAt < this.cooldownMs) return false
      this.transition('half-open')
    }
    // half-open: admit while probe slots remain
    if (this.probesInFlight >= this.halfOpenMax) return false
    this.probesInFlight++
    return true
  }

  /**
   * Records a successful outcome. Closes a half-open breaker and resets the
   * consecutive-failure counter. Successes recorded while the breaker is open
   * (e.g. from an old in-flight request) do not change the state.
   */
  recordSuccess(): void {
    this.totalSuccesses++
    if (this.circuitState === 'half-open') {
      this.transition('closed')
      this.consecutiveFailures = 0
    } else if (this.circuitState === 'closed') {
      this.consecutiveFailures = 0
    }
  }

  /**
   * Records a failed outcome. Failures for which `failureFilter` returns
   * false are ignored entirely. Counted failures trip the breaker to open
   * once the consecutive count reaches `failureThreshold`; a failure while
   * half-open re-opens it with a fresh cooldown.
   */
  recordFailure(err?: unknown): void {
    if (!this.failureFilter(err)) return
    this.consecutiveFailures++
    if (this.circuitState === 'half-open') {
      this.transition('open')
    } else if (
      this.circuitState === 'closed' &&
      this.consecutiveFailures >= this.failureThreshold
    ) {
      this.transition('open')
    }
  }

  private transition(next: CircuitState): void {
    this.circuitState = next
    this.lastStateChangeAt = this.now()
    this.probesInFlight = 0
    if (next === 'open') this.openedAt = this.lastStateChangeAt
  }
}
