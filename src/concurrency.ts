/**
 * Concurrency control primitives: a counting semaphore with FIFO fairness and
 * a token-bucket rate limiter. Both are provider-agnostic and safe to share
 * across requests.
 */

/**
 * A counting semaphore that bounds concurrent operations and queues
 * additional waiters in **FIFO order**.
 *
 * The semaphore is pull-based: callers acquire a slot (or await one) and
 * release it when done — there is no unbounded internal queue of work items,
 * so backpressure is applied at the call site.
 *
 * @example
 * ```ts
 * const semaphore = new Semaphore(4)
 * const results = await Promise.all(
 *   requests.map((req) => semaphore.withLock(() => provider.complete(req))),
 * )
 * ```
 */
export class Semaphore {
  private waiters: Array<() => void> = []
  private activeCount = 0
  /** Configured maximum number of concurrent slot holders. */
  readonly limit: number

  constructor(limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new TypeError(`limit must be an integer >= 1, received ${limit}`)
    }
    this.limit = limit
  }

  /** Number of slots currently held. */
  get active(): number {
    return this.activeCount
  }

  /** Number of waiters blocked in `acquire()`. */
  get queued(): number {
    return this.waiters.length
  }

  /**
   * Acquires a slot, resolving immediately when one is free and FIFO-queued
   * otherwise. Resolves with a `release` function that must be called exactly
   * once.
   */
  acquire(): Promise<() => void> {
    if (this.activeCount < this.limit) {
      this.activeCount++
      return Promise.resolve(() => this.release())
    }
    return new Promise<() => void>((resolve) => {
      this.waiters.push(() => {
        this.activeCount++
        resolve(() => this.release())
      })
    })
  }

  /**
   * Acquires a slot without waiting. Returns the `release` function, or
   * `undefined` when the semaphore is saturated.
   */
  tryAcquire(): (() => void) | undefined {
    if (this.activeCount >= this.limit) return undefined
    this.activeCount++
    return () => this.release()
  }

  /**
   * Runs `fn` while holding one slot. The slot is always released — on
   * success, on error, and on cancellation of the returned promise.
   */
  async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire()
    try {
      return await fn()
    } finally {
      release()
    }
  }

  private release(): void {
    if (this.activeCount === 0) return
    this.activeCount--
    const next = this.waiters.shift()
    if (next) next()
  }
}

/** Constructor options for {@link RateLimiter}. */
export interface RateLimiterOptions {
  /** Sustained refill rate. Must be > 0. */
  tokensPerSecond: number
  /** Bucket capacity (initial tokens). Must be an integer >= 1. */
  burst: number
  /** Injectable clock (milliseconds). Defaults to `Date.now`. */
  now?: () => number
}

/**
 * Token-bucket rate limiter. The bucket starts full (`burst` tokens); each
 * `acquire()` consumes one whole token; tokens refill continuously at
 * `tokensPerSecond` up to `burst`. `acquire()` waits until a token is
 * available.
 *
 * @example
 * ```ts
 * const limiter = new RateLimiter({ tokensPerSecond: 10, burst: 20 })
 * await limiter.acquire()
 * ```
 */
export class RateLimiter {
  private readonly tokensPerSecond: number
  private readonly burst: number
  private readonly now: () => number
  private tokens: number
  private lastRefill: number

  constructor(opts: RateLimiterOptions) {
    if (!Number.isFinite(opts.tokensPerSecond) || opts.tokensPerSecond <= 0) {
      throw new TypeError(
        `tokensPerSecond must be a finite number > 0, received ${opts.tokensPerSecond}`
      )
    }
    if (!Number.isInteger(opts.burst) || opts.burst < 1) {
      throw new TypeError(`burst must be an integer >= 1, received ${opts.burst}`)
    }
    this.tokensPerSecond = opts.tokensPerSecond
    this.burst = opts.burst
    this.now = opts.now ?? Date.now
    this.tokens = opts.burst
    this.lastRefill = this.now()
  }

  /**
   * Fractional tokens currently available (refilled lazily to "now").
   * Whole tokens are what `acquire()` consumes.
   */
  get availableTokens(): number {
    this.refill()
    return this.tokens
  }

  /** Consumes one token, waiting until one is available if the bucket is dry. */
  async acquire(): Promise<void> {
    for (;;) {
      this.refill()
      if (this.tokens >= 1) {
        this.tokens -= 1
        return
      }
      const deficit = 1 - this.tokens
      const waitMs = Math.max(1, Math.ceil((deficit / this.tokensPerSecond) * 1000))
      await new Promise<void>((resolve) => {
        setTimeout(resolve, waitMs)
      })
    }
  }

  private refill(): void {
    const current = this.now()
    const elapsed = current - this.lastRefill
    if (elapsed <= 0) return
    this.tokens = Math.min(this.burst, this.tokens + (elapsed / 1000) * this.tokensPerSecond)
    this.lastRefill = current
  }
}
