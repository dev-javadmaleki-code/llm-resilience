import { describe, expect, it, vi } from 'vitest'
import * as fc from 'fast-check'
import { withRetry, computeBackoffDelay, applyJitter } from '../../src/retry.js'
import { ProviderError } from '../../src/types.js'

/** Deterministic sleep replacement that records every requested delay. */
function recordingSleep(): { sleep: (ms: number) => Promise<void>; delays: number[] } {
  const delays: number[] = []
  return {
    delays,
    sleep: (ms: number) => {
      delays.push(ms)
      return Promise.resolve()
    },
  }
}

describe('computeBackoffDelay', () => {
  it('grows exponentially with the attempt number', () => {
    const policy = { initialDelayMs: 200, maxDelayMs: 5_000, backoffMultiplier: 2 }
    expect(computeBackoffDelay(policy, 1)).toBe(200)
    expect(computeBackoffDelay(policy, 2)).toBe(400)
    expect(computeBackoffDelay(policy, 3)).toBe(800)
    expect(computeBackoffDelay(policy, 4)).toBe(1_600)
  })

  it('caps the delay at maxDelayMs', () => {
    const policy = { initialDelayMs: 100, maxDelayMs: 250, backoffMultiplier: 10 }
    expect(computeBackoffDelay(policy, 1)).toBe(100)
    expect(computeBackoffDelay(policy, 2)).toBe(250)
    expect(computeBackoffDelay(policy, 9)).toBe(250)
  })
})

describe('applyJitter', () => {
  it('returns the exact delay with jitter none', () => {
    expect(applyJitter(1_000, 'none')).toBe(1_000)
  })

  it('full jitter stays within [0, delay] (property)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (delay, _random) => {
          const jittered = applyJitter(delay, 'full')
          return jittered >= 0 && jittered <= delay
        }
      )
    )
  })

  it('equal jitter stays within [delay/2, delay] (property)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 10_000 }), (delay) => {
        const jittered = applyJitter(delay, 'equal')
        return jittered >= delay / 2 && jittered <= delay
      })
    )
  })

  it('full jitter bounds: random 0 → 0, random ~1 → ~delay', () => {
    const random = vi.spyOn(Math, 'random')
    random.mockReturnValue(0)
    expect(applyJitter(500, 'full')).toBe(0)
    random.mockReturnValue(0.999999)
    expect(applyJitter(500, 'full')).toBeCloseTo(500, 3)
    random.mockRestore()
  })

  it('equal jitter bounds: random 0 → delay/2, random ~1 → ~delay', () => {
    const random = vi.spyOn(Math, 'random')
    random.mockReturnValue(0)
    expect(applyJitter(500, 'equal')).toBe(250)
    random.mockReturnValue(0.999999)
    expect(applyJitter(500, 'equal')).toBeCloseTo(500, 3)
    random.mockRestore()
  })
})

describe('withRetry', () => {
  it('returns the value when the first attempt succeeds', async () => {
    const fn = vi.fn(async () => 42)
    const { sleep, delays } = recordingSleep()
    const result = await withRetry(fn, {}, { sleep })
    expect(result).toBe(42)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(delays).toEqual([])
  })

  it('retries until success and reports the attempt count', async () => {
    let calls = 0
    const fn = vi.fn(async () => {
      calls++
      if (calls < 3) throw ProviderError.rateLimit('limited')
      return 'ok'
    })
    const { sleep, delays } = recordingSleep()
    const result = await withRetry(fn, { jitter: 'none' }, { sleep })
    expect(result).toBe('ok')
    expect(fn).toHaveBeenCalledTimes(3)
    expect(delays).toEqual([200, 400])
  })

  it('throws the last error when attempts are exhausted', async () => {
    const failure = ProviderError.server('down')
    const fn = vi.fn(async () => {
      throw failure
    })
    const { sleep, delays } = recordingSleep()
    await expect(withRetry(fn, { jitter: 'none' }, { sleep })).rejects.toBe(failure)
    expect(fn).toHaveBeenCalledTimes(3)
    expect(delays).toEqual([200, 400])
  })

  it('backoff grows exponentially and is capped at maxDelayMs', async () => {
    let calls = 0
    const fn = vi.fn(async () => {
      calls++
      if (calls <= 4) throw ProviderError.network('flake')
      return 'ok'
    })
    const { sleep, delays } = recordingSleep()
    await withRetry(
      fn,
      {
        maxAttempts: 5,
        initialDelayMs: 100,
        maxDelayMs: 250,
        backoffMultiplier: 10,
        jitter: 'none',
      },
      { sleep }
    )
    expect(delays).toEqual([100, 250, 250, 250])
  })

  it('non-retryable errors throw immediately without sleeping', async () => {
    const failure = ProviderError.invalidRequest('bad')
    const fn = vi.fn(async () => {
      throw failure
    })
    const { sleep, delays } = recordingSleep()
    await expect(withRetry(fn, {}, { sleep })).rejects.toBe(failure)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(delays).toEqual([])
  })

  it('a custom retryIf predicate is respected', async () => {
    const ignorable = new Error('ignore me')
    const fatal = new Error('fatal')
    const errors = [ignorable, ignorable, fatal]
    const fn = vi.fn(async () => {
      const err = errors.shift()
      if (err) throw err
      return 'ok'
    })
    const { sleep } = recordingSleep()
    const policy = { maxAttempts: 5, retryIf: (err: unknown) => err === ignorable }
    await expect(withRetry(fn, policy, { sleep })).rejects.toBe(fatal)
    expect(fn).toHaveBeenCalledTimes(3)
  })

  it('unknown (non-ProviderError) errors are retried by default', async () => {
    let calls = 0
    const fn = vi.fn(async () => {
      calls++
      if (calls === 1) throw new Error('plain failure')
      return 'recovered'
    })
    const { sleep } = recordingSleep()
    const result = await withRetry(fn, { jitter: 'none' }, { sleep })
    expect(result).toBe('recovered')
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('onRetry receives the error, the jittered delay and the failed attempt', async () => {
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
    const failure = ProviderError.rateLimit('limited')
    let calls = 0
    const fn = vi.fn(async () => {
      calls++
      if (calls <= 2) throw failure
      return 'ok'
    })
    const onRetry = vi.fn()
    const { sleep } = recordingSleep()
    await withRetry(fn, { initialDelayMs: 200, backoffMultiplier: 2 }, { onRetry, sleep })
    expect(onRetry).toHaveBeenCalledTimes(2)
    expect(onRetry).toHaveBeenNthCalledWith(1, failure, 100, 1) // full jitter, random 0.5
    expect(onRetry).toHaveBeenNthCalledWith(2, failure, 200, 2)
    random.mockRestore()
  })

  it('onRetry is not called when the first attempt succeeds', async () => {
    const onRetry = vi.fn()
    await withRetry(async () => 'ok', {}, { onRetry })
    expect(onRetry).not.toHaveBeenCalled()
  })

  it('maxAttempts of 1 performs exactly one attempt', async () => {
    const failure = ProviderError.rateLimit('nope')
    const fn = vi.fn(async () => {
      throw failure
    })
    const { sleep, delays } = recordingSleep()
    await expect(withRetry(fn, { maxAttempts: 1 }, { sleep })).rejects.toBe(failure)
    expect(fn).toHaveBeenCalledTimes(1)
    expect(delays).toEqual([])
  })

  it('throws ProviderError.canceled when the signal is already aborted', async () => {
    const fn = vi.fn(async () => 'never')
    const controller = new AbortController()
    controller.abort()
    await expect(withRetry(fn, {}, { signal: controller.signal })).rejects.toMatchObject({
      code: 'canceled',
      retryable: false,
    })
    expect(fn).not.toHaveBeenCalled()
  })

  it('cancels between attempts when the signal aborts during backoff', async () => {
    const failure = ProviderError.rateLimit('limited')
    const fn = vi.fn(async () => {
      throw failure
    })
    const controller = new AbortController()
    const sleep = (): Promise<void> => {
      controller.abort() // abort while waiting for the next attempt
      return Promise.resolve()
    }
    await expect(withRetry(fn, {}, { signal: controller.signal, sleep })).rejects.toMatchObject({
      code: 'canceled',
    })
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('cancels before the next attempt when the signal aborts during sleep', async () => {
    const failure = ProviderError.server('down')
    const fn = vi.fn(async () => {
      throw failure
    })
    const controller = new AbortController()
    let slept = 0
    const sleep = (): Promise<void> => {
      slept++
      if (slept === 2) controller.abort()
      return Promise.resolve()
    }
    await expect(
      withRetry(fn, { maxAttempts: 5 }, { signal: controller.signal, sleep })
    ).rejects.toMatchObject({ code: 'canceled' })
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('cancels when the signal aborts while a failed attempt is settling', async () => {
    const controller = new AbortController()
    const fn = (): Promise<string> =>
      new Promise((_, reject) => {
        setTimeout(() => reject(ProviderError.rateLimit('limited')), 20)
      })
    setTimeout(() => controller.abort(), 5)
    await expect(withRetry(fn, {}, { signal: controller.signal })).rejects.toMatchObject({
      code: 'canceled',
    })
  })

  it('does not sleep at all when attempts are exhausted', async () => {
    const failure = ProviderError.rateLimit('limited')
    const fn = vi.fn(async () => {
      throw failure
    })
    const { sleep, delays } = recordingSleep()
    await expect(withRetry(fn, { maxAttempts: 2 }, { sleep })).rejects.toBe(failure)
    expect(delays).toHaveLength(1) // only between attempt 1 and 2
  })

  it('validates the policy numbers', async () => {
    const fn = async (): Promise<number> => 1
    await expect(withRetry(fn, { maxAttempts: 0 })).rejects.toThrow(TypeError)
    await expect(withRetry(fn, { maxAttempts: 1.5 })).rejects.toThrow(TypeError)
    await expect(withRetry(fn, { initialDelayMs: -1 })).rejects.toThrow(TypeError)
    await expect(withRetry(fn, { maxDelayMs: Number.NaN })).rejects.toThrow(TypeError)
    await expect(withRetry(fn, { backoffMultiplier: 0.5 })).rejects.toThrow(TypeError)
  })
})
