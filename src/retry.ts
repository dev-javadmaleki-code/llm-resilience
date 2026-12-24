import { ProviderError } from './types.js'

/**
 * Retry with exponential backoff and jitter.
 *
 * Delay after the failure of attempt *n* (1-based) is
 * `min(initialDelayMs * backoffMultiplier^(n-1), maxDelayMs)`, then jitter is
 * applied:
 *
 * - `'full'` — uniform random in `[0, delay)` (default; best herd protection)
 * - `'equal'` — uniform random in `[delay/2, delay)`
 * - `'none'` — exact delay
 */

/** Tuning knobs for {@link withRetry}. All fields optional; defaults shown. */
export interface RetryPolicy {
  /** Maximum total attempts, including the first. Default `3`. */
  maxAttempts?: number
  /** Backoff after the first failure, in milliseconds. Default `200`. */
  initialDelayMs?: number
  /** Upper bound for any single backoff delay. Default `5_000`. */
  maxDelayMs?: number
  /** Exponential growth factor. Default `2`. */
  backoffMultiplier?: number
  /** Jitter strategy. Default `'full'`. */
  jitter?: 'full' | 'none' | 'equal'
  /**
   * Predicate deciding whether an error is worth retrying. Defaults to
   * retrying non-{@link ProviderError} errors and `ProviderError`s whose
   * `retryable` flag is set.
   */
  retryIf?: (err: unknown) => boolean
}

/** Runtime knobs for a single `withRetry` invocation. */
export interface RetryOptions {
  /** Notified after every failed attempt that will be retried. */
  onRetry?: (err: unknown, nextDelayMs: number, attempt: number) => void
  /** Cancellation. Checked before the first attempt and between attempts. */
  signal?: AbortSignal
  /** Injectable sleep function (tests pass a deterministic fake). */
  sleep?: (ms: number) => Promise<void>
}

const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_INITIAL_DELAY_MS = 200
const DEFAULT_MAX_DELAY_MS = 5_000
const DEFAULT_BACKOFF_MULTIPLIER = 2

/** Default retry predicate: unknown errors and retryable `ProviderError`s. */
export function defaultRetryIf(err: unknown): boolean {
  return !(err instanceof ProviderError) || err.retryable
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

/**
 * Base backoff delay after the failure of `attempt` (1-based), before jitter.
 * Capped at `maxDelayMs`.
 */
export function computeBackoffDelay(
  policy: Pick<Required<RetryPolicy>, 'initialDelayMs' | 'maxDelayMs' | 'backoffMultiplier'>,
  attempt: number
): number {
  const raw = policy.initialDelayMs * Math.pow(policy.backoffMultiplier, attempt - 1)
  return Math.min(raw, policy.maxDelayMs)
}

/** Applies the jitter strategy to a base delay. */
export function applyJitter(delay: number, jitter: 'full' | 'none' | 'equal'): number {
  switch (jitter) {
    case 'full':
      return Math.random() * delay
    case 'equal':
      return delay / 2 + (Math.random() * delay) / 2
    case 'none':
      return delay
  }
}

/**
 * Runs `fn` with retries and exponential backoff.
 *
 * - Non-retryable errors (per the policy's `retryIf`) throw immediately.
 * - When attempts are exhausted, the **last** error is rethrown unchanged.
 * - An aborted `signal` (checked before the first attempt and between
 *   attempts) throws `ProviderError.canceled()`.
 *
 * @example
 * ```ts
 * const value = await withRetry(() => provider.complete(req), {
 *   maxAttempts: 4,
 *   initialDelayMs: 100,
 * })
 * ```
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  policy: RetryPolicy = {},
  opts: RetryOptions = {}
): Promise<T> {
  const maxAttempts = policy.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
  const initialDelayMs = policy.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
  const maxDelayMs = policy.maxDelayMs ?? DEFAULT_MAX_DELAY_MS
  const backoffMultiplier = policy.backoffMultiplier ?? DEFAULT_BACKOFF_MULTIPLIER
  const jitter = policy.jitter ?? 'full'
  const retryIf = policy.retryIf ?? defaultRetryIf
  const sleep = opts.sleep ?? defaultSleep
  const signal = opts.signal

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new TypeError(`maxAttempts must be an integer >= 1, received ${maxAttempts}`)
  }
  if (!Number.isFinite(initialDelayMs) || initialDelayMs < 0) {
    throw new TypeError(`initialDelayMs must be a finite number >= 0, received ${initialDelayMs}`)
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < 0) {
    throw new TypeError(`maxDelayMs must be a finite number >= 0, received ${maxDelayMs}`)
  }
  if (!Number.isFinite(backoffMultiplier) || backoffMultiplier < 1) {
    throw new TypeError(
      `backoffMultiplier must be a finite number >= 1, received ${backoffMultiplier}`
    )
  }

  let attempt = 1
  for (;;) {
    if (signal?.aborted) throw ProviderError.canceled()
    try {
      return await fn()
    } catch (err) {
      if (attempt >= maxAttempts) throw err
      if (!retryIf(err)) throw err
      if (signal?.aborted) throw ProviderError.canceled()
      const base = computeBackoffDelay({ initialDelayMs, maxDelayMs, backoffMultiplier }, attempt)
      const delay = applyJitter(base, jitter)
      opts.onRetry?.(err, delay, attempt)
      await sleep(delay)
      attempt++
    }
  }
}
