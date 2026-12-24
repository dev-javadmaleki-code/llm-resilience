/**
 * Bounded, priority-aware, per-provider concurrency limiter.
 *
 * One {@link SemaphoreLimiter} instance guards one protection domain — by
 * default one provider. Because limiters are independent, a saturated
 * provider never blocks unrelated providers (its queue only delays its own
 * requests).
 *
 * Scheduling model:
 * - at most `concurrency` tasks run in parallel;
 * - beyond that, tasks wait in a **bounded** waiting room of `capacity`
 *   entries — a full room rejects immediately with {@link QueueOverflowError};
 * - waiting tasks are picked by **aged priority**:
 *   `effectivePriority = priority - waitedMs / agingStepMs` (lower wins,
 *   ties break FIFO). Aging guarantees that a low-priority task outranks
 *   newly-arrived higher-priority tasks once it has waited long enough —
 *   no starvation;
 * - a waiter can be cancelled (caller `AbortSignal`) or expire
 *   (`queueTimeoutMs`), which removes it from the queue and rejects it.
 */
import {
  ClientClosedError,
  QueueOverflowError,
  RequestAbortedError,
  TimeoutError,
} from './errors.js'
import type { QueueSnapshot } from './types.js'
import type { TimeSource } from './time.js'

export interface LimiterOptions {
  concurrency: number
  capacity: number
  queueTimeoutMs: number
  agingStepMs: number
  time: TimeSource
}

export interface RunOptions {
  /** 0 = highest priority. Default 0. */
  priority?: number
  signal?: AbortSignal
}

interface Waiter {
  priority: number
  enqueuedAt: number
  settled: boolean
  resolve: () => void
  reject: (error: unknown) => void
  signal?: AbortSignal
  onAbort?: () => void
  cancelTimeout?: () => void
}

export class SemaphoreLimiter {
  private running = 0
  private waiters: Waiter[] = []
  private closed = false
  private readonly stats = {
    totalAcquired: 0,
    totalRejected: 0,
    totalQueueTimeouts: 0,
    totalAborts: 0,
    highWaterMark: 0,
    totalWaitMs: 0,
  }

  constructor(
    readonly provider: string,
    private readonly options: LimiterOptions
  ) {}

  /**
   * Run `task` under the semaphore. Resolves with the task result once a
   * slot was acquired and the task completed; rejects on queue overflow,
   * queue timeout, caller abort, or with the task's own error.
   */
  run<T>(task: () => Promise<T>, options: RunOptions = {}): Promise<T> {
    if (this.closed) return Promise.reject(new ClientClosedError())
    if (options.signal?.aborted) {
      return Promise.reject(new RequestAbortedError('aborted before queueing'))
    }
    if (this.running < this.options.concurrency) {
      return this.execute(task)
    }
    if (this.waiters.length >= this.options.capacity) {
      this.stats.totalRejected++
      return Promise.reject(
        new QueueOverflowError(
          `provider "${this.provider}" queue is full ` +
            `(${this.waiters.length}/${this.options.capacity} waiting, ` +
            `${this.running}/${this.options.concurrency} running)`,
          this.provider
        )
      )
    }
    return this.enqueue(task, options.priority ?? 0, options.signal)
  }

  private enqueue<T>(task: () => Promise<T>, priority: number, signal?: AbortSignal): Promise<T> {
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        priority,
        enqueuedAt: this.options.time.now(),
        settled: false,
        resolve,
        reject,
        signal,
      }
      this.waiters.push(waiter)
      if (this.waiters.length > this.stats.highWaterMark) {
        this.stats.highWaterMark = this.waiters.length
      }
      waiter.cancelTimeout = this.options.time.setTimeout(() => {
        this.remove(waiter)
        this.stats.totalQueueTimeouts++
        this.settle(
          waiter,
          'reject',
          new TimeoutError('queue', `timed out waiting for provider "${this.provider}"`)
        )
      }, this.options.queueTimeoutMs)
      if (signal) {
        const onAbort = () => {
          this.remove(waiter)
          this.stats.totalAborts++
          this.settle(
            waiter,
            'reject',
            new RequestAbortedError(`aborted while queued for "${this.provider}"`)
          )
        }
        waiter.onAbort = onAbort
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }).then(() => this.execute(task))
  }

  private execute<T>(task: () => Promise<T>): Promise<T> {
    this.running++
    this.stats.totalAcquired++
    return task().finally(() => {
      this.running--
      this.dispatch()
    })
  }

  /** Hand freed slots to the best aged-priority waiters. */
  private dispatch(): void {
    while (this.running < this.options.concurrency && this.waiters.length > 0) {
      const index = this.pickBest()
      const waiter = this.waiters[index]
      if (!waiter) return
      this.waiters.splice(index, 1)
      this.stats.totalWaitMs += this.options.time.now() - waiter.enqueuedAt
      this.settle(waiter, 'resolve')
    }
  }

  /** Lower effective priority wins; ties break FIFO (insertion order). */
  private pickBest(): number {
    const now = this.options.time.now()
    let bestIndex = -1
    let bestScore = Number.POSITIVE_INFINITY
    for (let i = 0; i < this.waiters.length; i++) {
      const waiter = this.waiters[i]
      if (!waiter) continue
      const score = waiter.priority - (now - waiter.enqueuedAt) / this.options.agingStepMs
      if (score < bestScore) {
        bestScore = score
        bestIndex = i
      }
    }
    return bestIndex
  }

  private remove(waiter: Waiter): void {
    const index = this.waiters.indexOf(waiter)
    if (index >= 0) this.waiters.splice(index, 1)
  }

  private settle(waiter: Waiter, kind: 'resolve' | 'reject', error?: unknown): void {
    if (waiter.settled) return
    waiter.settled = true
    waiter.cancelTimeout?.()
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener('abort', waiter.onAbort)
    }
    if (kind === 'resolve') waiter.resolve()
    else waiter.reject(error)
  }

  /** Reject all queued waiters and refuse new work. In-flight tasks finish. */
  close(): void {
    if (this.closed) return
    this.closed = true
    for (const waiter of [...this.waiters]) {
      this.settle(waiter, 'reject', new ClientClosedError())
    }
    this.waiters = []
  }

  snapshot(): QueueSnapshot {
    return {
      provider: this.provider,
      running: this.running,
      queued: this.waiters.length,
      capacity: this.options.capacity,
      totalAcquired: this.stats.totalAcquired,
      totalRejected: this.stats.totalRejected,
      totalQueueTimeouts: this.stats.totalQueueTimeouts,
      totalAborts: this.stats.totalAborts,
      highWaterMark: this.stats.highWaterMark,
      totalWaitMs: this.stats.totalWaitMs,
    }
  }
}
