import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ClientClosedError,
  QueueOverflowError,
  RequestAbortedError,
  SemaphoreLimiter,
  TimeoutError,
  defaultTimeSource,
} from '../../src/index.js'
import type { TimeSource } from '../../src/index.js'

/**
 * Time-dependent queue behavior is tested with Vitest fake timers, which
 * patch the same globals (`Date.now`, `setTimeout`) that `defaultTimeSource`
 * reads — so the production time source stays fully exercised.
 */

const deferred = <T>() => {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

const neverEndingTask = () => new Promise<never>(() => {})

describe('SemaphoreLimiter', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  const makeLimiter = (
    overrides: Partial<ConstructorParameters<typeof SemaphoreLimiter>[1]> = {}
  ) =>
    new SemaphoreLimiter('openai', {
      concurrency: 1,
      capacity: 10,
      queueTimeoutMs: 5_000,
      agingStepMs: 1_000,
      time: defaultTimeSource,
      ...overrides,
    })

  it('runs immediately while below the concurrency limit', async () => {
    const limiter = makeLimiter({ concurrency: 2 })
    const started: number[] = []
    const results = await Promise.all([
      limiter.run(async () => {
        started.push(1)
        return 'a'
      }),
      limiter.run(async () => {
        started.push(2)
        return 'b'
      }),
    ])
    expect(results).toEqual(['a', 'b'])
    expect(started).toHaveLength(2)
    expect(limiter.snapshot().running).toBe(0)
    expect(limiter.snapshot().totalAcquired).toBe(2)
  })

  it('blocks extra tasks and releases slots when tasks finish (FIFO)', async () => {
    const limiter = makeLimiter({ concurrency: 1 })
    const first = deferred<void>()
    const order: string[] = []
    const p1 = limiter.run(async () => {
      order.push('one')
      await first.promise
      return 1
    })
    const p2 = limiter.run(async () => {
      order.push('two')
      return 2
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(order).toEqual(['one'])
    expect(limiter.snapshot().running).toBe(1)
    expect(limiter.snapshot().queued).toBe(1)
    first.resolve()
    await Promise.all([p1, p2])
    expect(order).toEqual(['one', 'two'])
  })

  it('rejects when the waiting room is full (bounded queue)', async () => {
    const limiter = makeLimiter({ concurrency: 1, capacity: 1 })
    const block = deferred<void>()
    const p1 = limiter.run(() => block.promise.then(() => 'one'))
    const queued = limiter.run(async () => 'two')
    await vi.advanceTimersByTimeAsync(0)
    await expect(limiter.run(async () => 'three')).rejects.toBeInstanceOf(QueueOverflowError)
    const snapshot = limiter.snapshot()
    expect(snapshot.queued).toBe(1)
    expect(snapshot.totalRejected).toBe(1)
    block.resolve()
    expect(await p1).toBe('one')
    expect(await queued).toBe('two')
  })

  it('rejects queued tasks that exceed the queue timeout', async () => {
    const limiter = makeLimiter({ concurrency: 1, queueTimeoutMs: 1_000 })
    const block = deferred<void>()
    const p1 = limiter.run(() => block.promise.then(() => 'one'))
    const p2 = limiter.run(async () => 'two')
    // Attach the rejection handler before advancing time so the rejection
    // is never briefly unhandled.
    const p2Expect = expect(p2).rejects.toMatchObject({ code: 'timeout', scope: 'queue' })
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(1_000)
    await p2Expect
    expect(limiter.snapshot().totalQueueTimeouts).toBe(1)
    block.resolve()
    expect(await p1).toBe('one')
  })

  it('removes and rejects queued tasks when their AbortSignal fires', async () => {
    const limiter = makeLimiter({ concurrency: 1 })
    const block = deferred<void>()
    const p1 = limiter.run(() => block.promise.then(() => 'one'))
    const controller = new AbortController()
    const p2 = limiter.run(async () => 'two', { signal: controller.signal })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    await expect(p2).rejects.toBeInstanceOf(RequestAbortedError)
    expect(limiter.snapshot().queued).toBe(0)
    expect(limiter.snapshot().totalAborts).toBe(1)
    block.resolve()
    expect(await p1).toBe('one')
  })

  it('rejects immediately when the signal is already aborted', async () => {
    const limiter = makeLimiter()
    const controller = new AbortController()
    controller.abort()
    await expect(
      limiter.run(neverEndingTask, { signal: controller.signal })
    ).rejects.toBeInstanceOf(RequestAbortedError)
  })

  it('serves waiting tasks by priority (lower number = higher priority)', async () => {
    const limiter = makeLimiter({ concurrency: 1 })
    const block = deferred<void>()
    const order: string[] = []
    const running = limiter.run(() => block.promise.then(() => 'running'))
    const tasks = [
      limiter.run(async () => void order.push('low'), { priority: 5 }),
      limiter.run(async () => void order.push('mid'), { priority: 3 }),
      limiter.run(async () => void order.push('high'), { priority: 0 }),
    ]
    await vi.advanceTimersByTimeAsync(0)
    block.resolve()
    await running
    await Promise.all(tasks)
    expect(order).toEqual(['high', 'mid', 'low'])
  })

  it('keeps FIFO order within the same priority', async () => {
    const limiter = makeLimiter({ concurrency: 1 })
    const block = deferred<void>()
    const order: number[] = []
    const running = limiter.run(() => block.promise.then(() => 'running'))
    const tasks = [1, 2, 3, 4].map((i) =>
      limiter.run(
        async () => {
          order.push(i)
        },
        { priority: 2 }
      )
    )
    await vi.advanceTimersByTimeAsync(0)
    block.resolve()
    await running
    await Promise.all(tasks)
    expect(order).toEqual([1, 2, 3, 4])
  })

  it('ages priority so low-priority waiters are not starved', async () => {
    const limiter = makeLimiter({ concurrency: 1, queueTimeoutMs: 10_000, agingStepMs: 1_000 })
    const block = deferred<void>()
    const order: string[] = []
    // A low-priority task (priority 4) waits while a task occupies the slot.
    const running = limiter.run(() => block.promise.then(() => 'running'))
    const lowTask = limiter.run(
      async () => {
        order.push('low-old')
      },
      { priority: 4 }
    )
    await vi.advanceTimersByTimeAsync(0)
    // After 4000ms the priority-4 task has aged to an effective priority of 0.
    await vi.advanceTimersByTimeAsync(4_000)
    // A fresh priority-0 task arrives — effective priority also 0.
    const highTask = limiter.run(
      async () => {
        order.push('high-new')
      },
      { priority: 0 }
    )
    await vi.advanceTimersByTimeAsync(0)
    block.resolve()
    await running
    await Promise.all([lowTask, highTask])
    // FIFO tie-break serves the aged low-priority task first: no starvation.
    expect(order).toEqual(['low-old', 'high-new'])
  })

  it('does not let a saturated provider block an unrelated limiter', async () => {
    const openaiLimiter = makeLimiter({ concurrency: 1 })
    const anthropicLimiter = new SemaphoreLimiter('anthropic', {
      concurrency: 2,
      capacity: 10,
      queueTimeoutMs: 5_000,
      agingStepMs: 1_000,
      time: defaultTimeSource,
    })
    const block = deferred<void>()
    const saturated = openaiLimiter.run(() => block.promise.then(() => 'openai'))
    const independent = await anthropicLimiter.run(async () => 'anthropic')
    expect(independent).toBe('anthropic')
    expect(anthropicLimiter.snapshot().totalWaitMs).toBe(0)
    block.resolve()
    expect(await saturated).toBe('openai')
  })

  it('records high water mark and aggregate wait time', async () => {
    const limiter = makeLimiter({ concurrency: 1 })
    const block = deferred<void>()
    const first = limiter.run(() => block.promise.then(() => 1))
    const second = limiter.run(async () => 2)
    const third = limiter.run(async () => 3)
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(2_000)
    block.resolve()
    expect(await first).toBe(1)
    expect(await second).toBe(2)
    expect(await third).toBe(3)
    const snapshot = limiter.snapshot()
    expect(snapshot.highWaterMark).toBe(2)
    expect(snapshot.totalWaitMs).toBeGreaterThan(0)
    expect(snapshot.totalAcquired).toBe(3)
  })

  it('propagates task errors and still dispatches waiters', async () => {
    const limiter = makeLimiter({ concurrency: 1 })
    const failing = limiter.run(async () => {
      throw new Error('task exploded')
    })
    await expect(failing).rejects.toThrow('task exploded')
    const after = await limiter.run(async () => 'recovered')
    expect(after).toBe('recovered')
    expect(limiter.snapshot().running).toBe(0)
  })

  it('rejects new work and queued waiters after close()', async () => {
    const limiter = makeLimiter({ concurrency: 1 })
    const block = deferred<void>()
    const first = limiter.run(() => block.promise.then(() => 1))
    const queued = limiter.run(async () => 2)
    await vi.advanceTimersByTimeAsync(0)
    limiter.close()
    await expect(queued).rejects.toBeInstanceOf(ClientClosedError)
    await expect(limiter.run(async () => 3)).rejects.toBeInstanceOf(ClientClosedError)
    block.resolve()
    expect(await first).toBe(1)
    limiter.close() // idempotent
  })

  it('reports the provider name in overflow errors', async () => {
    const limiter = makeLimiter({ concurrency: 1, capacity: 0 })
    const block = deferred<void>()
    const first = limiter.run(() => block.promise.then(() => 1))
    const overflow = limiter.run(async () => 2)
    await expect(overflow).rejects.toMatchObject({
      code: 'queue_overflow',
      provider: 'openai',
    })
    block.resolve()
    expect(await first).toBe(1)
  })

  it('works with a manual TimeSource (injectable clock)', async () => {
    let clock = 10_000
    const manual: TimeSource = {
      now: () => clock,
      sleep: async (ms) => {
        clock += ms
      },
      setTimeout: (callback) => {
        callback()
        return () => {}
      },
    }
    const limiter = new SemaphoreLimiter('manual', {
      concurrency: 1,
      capacity: 5,
      queueTimeoutMs: 1_000,
      agingStepMs: 1_000,
      time: manual,
    })
    const block = deferred<void>()
    const first = limiter.run(() => block.promise.then(() => 1))
    const second = limiter.run(async () => 2)
    // queueTimeoutMs=1_000: the immediate callback makes it time out at once.
    block.resolve()
    expect(await first).toBe(1)
    await expect(second).rejects.toBeInstanceOf(TimeoutError)
  })
})
