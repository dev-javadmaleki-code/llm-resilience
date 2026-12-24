/**
 * Injectable time source.
 *
 * All time-dependent logic in this library (circuit-breaker windows, backoff
 * sleeps, budget windows, queue timeouts, latency EMA timestamps) reads the
 * clock through a {@link TimeSource}. The default implementation uses
 * `Date.now()` and native timers; tests substitute deterministic sources
 * (or Vitest fake timers, which patch the same globals).
 */
import { RequestAbortedError } from './errors.js'

export interface TimeSource {
  /** Current wall-clock time in milliseconds (monotonicity not required). */
  now(): number
  /**
   * Sleep for `ms` milliseconds. Rejects with {@link RequestAbortedError}
   * if `signal` fires before the sleep completes.
   */
  sleep(ms: number, signal?: AbortSignal): Promise<void>
  /**
   * Schedule `callback` after `ms` milliseconds; returns a cancel function.
   * Used for queue timeouts (which need cancellation, unlike `sleep`).
   */
  setTimeout(callback: () => void, ms: number): () => void
}

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve, reject) => {
    if (ms <= 0) {
      if (signal?.aborted) reject(new RequestAbortedError('aborted before sleep'))
      else resolve()
      return
    }
    if (signal?.aborted) {
      reject(new RequestAbortedError('aborted before sleep'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new RequestAbortedError('aborted during sleep'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

export const defaultTimeSource: TimeSource = {
  now: () => Date.now(),
  sleep: defaultSleep,
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms)
    return () => clearTimeout(timer)
  },
}
