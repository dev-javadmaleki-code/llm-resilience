/**
 * Circuit breaker with a bucketed sliding-window failure-rate policy.
 *
 * States follow the classic model:
 * - `closed`   — traffic flows; successes/failures are recorded in a sliding
 *   window. When the window holds at least `minimumThroughput` requests and
 *   the failure rate reaches `failureRateThreshold`, the breaker **opens**.
 * - `open`     — cooldown. No traffic (except the transition below). After
 *   `recoveryTimeoutMs` the breaker lazily transitions to `half-open`.
 * - `half-open`— up to `halfOpenMaxConcurrentProbes` probe requests are
 *   admitted. The first success **closes** the breaker (window resets); a
 *   failure re-**opens** it for another cooldown. Recovery is only possible
 *   through a successful half-open probe.
 *
 * The sliding window is implemented with `bucketCount` fixed buckets of
 * `rollingWindowMs / bucketCount` each — O(1) memory, no per-request
 * timestamps. A bucket is counted while any part of it intersects the last
 * `rollingWindowMs`.
 */
import type { BreakerSnapshot, BreakerState } from './types.js'
import type { TimeSource } from './time.js'

export interface BreakerStateChangeEvent {
  from: BreakerState
  to: BreakerState
  reason: 'failure-rate' | 'cooldown-elapsed' | 'half-open-success' | 'half-open-failure'
  at: number
  failureRate: number
  windowRequests: number
}

export interface BreakerOptions {
  failureRateThreshold: number
  minimumThroughput: number
  rollingWindowMs: number
  recoveryTimeoutMs: number
  halfOpenMaxConcurrentProbes: number
  /** Number of window buckets (>= 2). Default 10. */
  bucketCount?: number
  /** When true the breaker never opens; all traffic flows (state stays `closed`). */
  disabled?: boolean
  time: TimeSource
  onStateChange?: (event: BreakerStateChangeEvent) => void
}

export interface BreakerTicket {
  allowed: boolean
  probe: boolean
  state: BreakerState
}

interface Bucket {
  epoch: number
  successes: number
  failures: number
}

interface WindowStats {
  requests: number
  failures: number
  successes: number
  failureRate: number
}

export class CircuitBreaker {
  private state: BreakerState = 'closed'
  private openedAt: number | null = null
  private halfOpenInFlight = 0
  private buckets: Bucket[]
  private readonly bucketMs: number
  private readonly bucketCount: number

  constructor(
    readonly id: string,
    private readonly options: BreakerOptions
  ) {
    this.bucketCount = options.bucketCount ?? 10
    this.bucketMs = options.rollingWindowMs / this.bucketCount
    this.buckets = CircuitBreaker.emptyBuckets(this.bucketCount)
  }

  private static emptyBuckets(count: number): Bucket[] {
    return Array.from({ length: count }, () => ({ epoch: -1, successes: 0, failures: 0 }))
  }

  /**
   * Ask whether a request may run. In `open` state this returns
   * `{ allowed: false }` until the cooldown elapsed, at which point the
   * breaker becomes `half-open` and the request is admitted as a probe
   * (subject to `halfOpenMaxConcurrentProbes`).
   */
  tryAcquire(now = this.options.time.now()): BreakerTicket {
    if (this.options.disabled) return { allowed: true, probe: false, state: 'closed' }
    if (this.state === 'open') {
      if (now < (this.openedAt ?? 0) + this.options.recoveryTimeoutMs) {
        return { allowed: false, probe: false, state: 'open' }
      }
      this.transition('half-open', 'cooldown-elapsed', now)
      this.halfOpenInFlight = 0
    }
    if (this.state === 'half-open') {
      if (this.halfOpenInFlight < this.options.halfOpenMaxConcurrentProbes) {
        this.halfOpenInFlight++
        return { allowed: true, probe: true, state: 'half-open' }
      }
      return { allowed: false, probe: false, state: 'half-open' }
    }
    return { allowed: true, probe: false, state: 'closed' }
  }

  /**
   * Non-mutating check: would a request be admitted right now? Used by the
   * router to exclude unavailable deployments without consuming a half-open
   * probe slot or advancing the cooldown transition.
   */
  wouldAllow(now = this.options.time.now()): boolean {
    if (this.options.disabled) return true
    if (this.state === 'open') {
      return now >= (this.openedAt ?? 0) + this.options.recoveryTimeoutMs
    }
    if (this.state === 'half-open') {
      return this.halfOpenInFlight < this.options.halfOpenMaxConcurrentProbes
    }
    return true
  }

  /** Record a successful outcome. */
  onSuccess(now = this.options.time.now()): void {
    if (this.options.disabled) return
    if (this.state === 'half-open') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1)
      this.record('success', now)
      if (this.state === 'half-open') {
        // First probe success closes the breaker; window starts fresh.
        this.transition('closed', 'half-open-success', now)
        this.buckets = CircuitBreaker.emptyBuckets(this.bucketCount)
      }
      return
    }
    this.record('success', now)
  }

  /** Record a failed outcome. */
  onFailure(now = this.options.time.now()): void {
    if (this.options.disabled) return
    if (this.state === 'half-open') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1)
      this.record('failure', now)
      this.transition('open', 'half-open-failure', now)
      return
    }
    this.record('failure', now)
    if (this.state === 'closed') this.maybeOpen(now)
  }

  /**
   * Release a half-open probe without recording an outcome (the attempt was
   * abandoned before execution, e.g. queue overflow or budget denial).
   */
  releaseProbe(): void {
    if (this.state === 'half-open') {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1)
    }
  }

  private record(outcome: 'success' | 'failure', now: number): void {
    const epoch = Math.floor(now / this.bucketMs)
    const index = epoch % this.bucketCount
    const bucket = this.buckets[index]
    if (!bucket) return
    if (bucket.epoch !== epoch) {
      bucket.epoch = epoch
      bucket.successes = 0
      bucket.failures = 0
    }
    bucket[outcome === 'success' ? 'successes' : 'failures']++
  }

  private maybeOpen(now: number): void {
    const stats = this.windowStats(now)
    if (
      stats.requests >= this.options.minimumThroughput &&
      stats.failureRate >= this.options.failureRateThreshold
    ) {
      this.transition('open', 'failure-rate', now)
    }
  }

  private windowStats(now: number): WindowStats {
    const windowStart = now - this.options.rollingWindowMs
    let successes = 0
    let failures = 0
    for (const bucket of this.buckets) {
      if (bucket.epoch < 0) continue
      const bucketStart = bucket.epoch * this.bucketMs
      const bucketEnd = bucketStart + this.bucketMs
      if (bucketEnd <= windowStart) continue
      successes += bucket.successes
      failures += bucket.failures
    }
    const requests = successes + failures
    return { requests, failures, successes, failureRate: requests === 0 ? 0 : failures / requests }
  }

  private transition(
    to: BreakerState,
    reason: BreakerStateChangeEvent['reason'],
    now: number
  ): void {
    const from = this.state
    if (from === to) return
    this.state = to
    if (to === 'open') this.openedAt = now
    if (to === 'closed') this.openedAt = null
    const stats = this.windowStats(now)
    this.options.onStateChange?.({
      from,
      to,
      reason,
      at: now,
      failureRate: stats.failureRate,
      windowRequests: stats.requests,
    })
  }

  snapshot(now = this.options.time.now()): BreakerSnapshot {
    const stats = this.windowStats(now)
    return {
      state: this.options.disabled ? 'closed' : this.state,
      failureRate: stats.failureRate,
      requests: stats.requests,
      failures: stats.failures,
      successes: stats.successes,
      inFlightProbes: this.halfOpenInFlight,
      openedAt: this.state === 'open' ? this.openedAt : null,
      nextHalfOpenAt:
        this.state === 'open' ? (this.openedAt ?? 0) + this.options.recoveryTimeoutMs : null,
    }
  }
}
