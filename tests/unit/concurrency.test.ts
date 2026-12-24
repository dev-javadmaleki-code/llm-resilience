import { describe, expect, it, vi } from 'vitest'
import { RateLimiter, Semaphore } from '../../src/concurrency.js'

describe('Semaphore', () => {
  it('rejects invalid limits', () => {
    expect(() => new Semaphore(0)).toThrow(TypeError)
    expect(() => new Semaphore(-1)).toThrow(TypeError)
    expect(() => new Semaphore(1.5)).toThrow(TypeError)
  })

  it('acquires up to the limit without waiting', async () => {
    const semaphore = new Semaphore(2)
    const first = await semaphore.acquire()
    const second = await semaphore.acquire()
    expect(semaphore.active).toBe(2)
    expect(semaphore.queued).toBe(0)
    first()
    second()
    expect(semaphore.active).toBe(0)
  })

  it('limits concurrency to N across 20 concurrent tasks', async () => {
    const semaphore = new Semaphore(3)
    let inFlight = 0
    let maxInFlight = 0
    await Promise.all(
      Array.from({ length: 20 }, () =>
        semaphore.withLock(async () => {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise((resolve) => setTimeout(resolve, 5))
          inFlight--
        })
      )
    )
    expect(maxInFlight).toBe(3)
    expect(semaphore.active).toBe(0)
    expect(semaphore.queued).toBe(0)
  })

  it('resolves queued waiters in FIFO order', async () => {
    const semaphore = new Semaphore(1)
    const first = await semaphore.acquire()
    const order: number[] = []
    const waiters = [1, 2, 3].map(async (id) => {
      const release = await semaphore.acquire()
      order.push(id)
      release()
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(semaphore.queued).toBe(3)
    first()
    await Promise.all(waiters)
    expect(order).toEqual([1, 2, 3])
    expect(semaphore.active).toBe(0)
  })

  it('reports the queued count while waiters are blocked', async () => {
    const semaphore = new Semaphore(1)
    const first = await semaphore.acquire()
    const waiter = semaphore.acquire().then((release) => release())
    await Promise.resolve()
    expect(semaphore.queued).toBe(1)
    first()
    await waiter
    expect(semaphore.queued).toBe(0)
  })

  it('tryAcquire succeeds below the limit and fails at the limit', () => {
    const semaphore = new Semaphore(1)
    const release = semaphore.tryAcquire()
    expect(release).toBeTypeOf('function')
    expect(semaphore.active).toBe(1)
    expect(semaphore.tryAcquire()).toBeUndefined()
    release!()
    expect(semaphore.active).toBe(0)
    expect(semaphore.tryAcquire()).toBeTypeOf('function')
  })

  it('releasing wakes the next FIFO waiter and transfers the slot', async () => {
    const semaphore = new Semaphore(1)
    const first = await semaphore.acquire()
    const second = semaphore.acquire()
    const third = semaphore.acquire()
    first()
    const releaseSecond = await second
    expect(semaphore.active).toBe(1)
    expect(semaphore.queued).toBe(1)
    releaseSecond()
    const releaseThird = await third
    releaseThird()
    expect(semaphore.active).toBe(0)
  })

  it('withLock returns the function result and releases the slot', async () => {
    const semaphore = new Semaphore(1)
    const result = await semaphore.withLock(async () => 'value')
    expect(result).toBe('value')
    expect(semaphore.active).toBe(0)
  })

  it('withLock releases the slot when the function throws', async () => {
    const semaphore = new Semaphore(1)
    await expect(
      semaphore.withLock(async () => {
        throw new Error('boom')
      })
    ).rejects.toThrow('boom')
    expect(semaphore.active).toBe(0)
    const release = await semaphore.acquire() // slot is free again
    release()
  })

  it('ignores a double release instead of going negative', () => {
    const semaphore = new Semaphore(1)
    const release = semaphore.tryAcquire()!
    release()
    release() // buggy caller; must not corrupt the counter
    expect(semaphore.active).toBe(0)
    expect(semaphore.tryAcquire()).toBeTypeOf('function')
  })

  it('withLock serializes access to the limit', async () => {
    const semaphore = new Semaphore(2)
    let inFlight = 0
    let maxInFlight = 0
    await Promise.all(
      Array.from({ length: 10 }, () =>
        semaphore.withLock(async () => {
          inFlight++
          maxInFlight = Math.max(maxInFlight, inFlight)
          await Promise.resolve()
          await Promise.resolve()
          inFlight--
        })
      )
    )
    expect(maxInFlight).toBeLessThanOrEqual(2)
    expect(semaphore.active).toBe(0)
  })
})

describe('RateLimiter', () => {
  it('rejects invalid options', () => {
    expect(() => new RateLimiter({ tokensPerSecond: 0, burst: 1 })).toThrow(TypeError)
    expect(() => new RateLimiter({ tokensPerSecond: -1, burst: 1 })).toThrow(TypeError)
    expect(() => new RateLimiter({ tokensPerSecond: 1, burst: 0 })).toThrow(TypeError)
    expect(() => new RateLimiter({ tokensPerSecond: 1, burst: 1.5 })).toThrow(TypeError)
  })

  it('starts with a full bucket', () => {
    const limiter = new RateLimiter({ tokensPerSecond: 2, burst: 4 })
    expect(limiter.availableTokens).toBe(4)
  })

  it('acquire consumes whole tokens', async () => {
    const limiter = new RateLimiter({ tokensPerSecond: 0.001, burst: 2 })
    await limiter.acquire()
    expect(limiter.availableTokens).toBe(1)
    await limiter.acquire()
    expect(limiter.availableTokens).toBe(0)
  })

  it('refills over time at the configured rate (injectable clock)', async () => {
    let t = 10_000
    const limiter = new RateLimiter({ tokensPerSecond: 2, burst: 4, now: () => t })
    for (let i = 0; i < 4; i++) await limiter.acquire() // drain the bucket
    expect(limiter.availableTokens).toBe(0)
    t += 500
    expect(limiter.availableTokens).toBeCloseTo(1, 5)
    t += 500
    expect(limiter.availableTokens).toBeCloseTo(2, 5)
    t += 60_000
    expect(limiter.availableTokens).toBe(4) // capped at burst
  })

  it('refill is capped at the burst size (injectable clock)', async () => {
    let t = 0
    const limiter = new RateLimiter({ tokensPerSecond: 100, burst: 3, now: () => t })
    for (let i = 0; i < 3; i++) await limiter.acquire() // drain the bucket
    expect(limiter.availableTokens).toBe(0)
    t += 10_000
    expect(limiter.availableTokens).toBe(3)
  })

  it('a dry bucket makes acquire wait until a token refills', async () => {
    vi.useFakeTimers()
    try {
      const limiter = new RateLimiter({ tokensPerSecond: 2, burst: 1 })
      await limiter.acquire() // consumes the only token
      let acquired = false
      const pending = limiter.acquire().then(() => {
        acquired = true
      })
      await Promise.resolve()
      expect(acquired).toBe(false)
      await vi.advanceTimersByTimeAsync(500) // 1 token per 500ms
      await pending
      expect(acquired).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('acquire spaces callers apart at the sustained rate', async () => {
    vi.useFakeTimers()
    try {
      const limiter = new RateLimiter({ tokensPerSecond: 4, burst: 1 })
      const stamps: number[] = []
      const pending = Promise.all(
        Array.from({ length: 3 }, () =>
          limiter.acquire().then(() => {
            stamps.push(Date.now())
          })
        )
      )
      await vi.advanceTimersByTimeAsync(1_000)
      await pending
      expect(stamps).toHaveLength(3)
      expect(stamps[1]! - stamps[0]!).toBeGreaterThanOrEqual(249)
      expect(stamps[2]! - stamps[1]!).toBeGreaterThanOrEqual(249)
    } finally {
      vi.useRealTimers()
    }
  })
})
