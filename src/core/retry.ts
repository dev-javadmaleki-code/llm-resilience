/**
 * Retry engine: backoff computation, jitter shaping and Retry-After handling.
 *
 * The engine answers one question per failed executed attempt: *when may the
 * next attempt run?* The orchestrator additionally enforces attempt caps,
 * the idempotency policy, retry budgets and the call deadline (see
 * orchestrator.ts).
 *
 * Delay rules (see docs/DECISIONS.md ADR 4 for rationale):
 * 1. `RateLimitError` with a server-provided `Retry-After` → honor the hint,
 *    capped at `maxRetryAfterMs`. **No jitter** is applied: the provider
 *    explicitly told us when it wants us back.
 * 2. Otherwise exponential backoff:
 *    `base(n) = initialDelayMs * multiplier^(n-1)` (n = retry number),
 *    capped at `maxDelayMs`, then shaped by the configured jitter mode:
 *    - `full`:  uniform in `[0, base)`
 *    - `equal`: uniform in `[base/2, base)`
 *    - `none`:  exactly `base`
 */
import { RateLimitError } from './errors.js'
import type { JitterMode, RetryPolicy } from './types.js'

export const DEFAULT_RETRYABLE_STATUSES = [408, 425, 429, 500, 502, 503, 504, 529] as const

export interface ResolvedRetryPolicy {
  maxAttempts: number
  maxAttemptsPerDeployment: number
  initialDelayMs: number
  maxDelayMs: number
  backoffMultiplier: number
  jitter: JitterMode
  retryableStatuses: number[]
  maxRetryAfterMs: number
  deadlineMs: number | null
}

export function resolveRetryPolicy(policy: RetryPolicy = {}): ResolvedRetryPolicy {
  return {
    maxAttempts: policy.maxAttempts ?? 3,
    maxAttemptsPerDeployment: policy.maxAttemptsPerDeployment ?? 1,
    initialDelayMs: policy.initialDelayMs ?? 500,
    maxDelayMs: policy.maxDelayMs ?? 8000,
    backoffMultiplier: policy.backoffMultiplier ?? 2,
    jitter: policy.jitter ?? 'full',
    retryableStatuses: policy.retryableStatuses
      ? [...policy.retryableStatuses]
      : [...DEFAULT_RETRYABLE_STATUSES],
    maxRetryAfterMs: policy.maxRetryAfterMs ?? 60_000,
    deadlineMs: policy.deadlineMs ?? null,
  }
}

/**
 * Exponential backoff base for retry number `retryNumber` (1 = the delay
 * before the first retry), already capped at `maxDelayMs`.
 */
export function computeBackoffDelay(policy: ResolvedRetryPolicy, retryNumber: number): number {
  const exponent = Math.max(0, retryNumber - 1)
  const raw = policy.initialDelayMs * Math.pow(policy.backoffMultiplier, exponent)
  return Math.min(raw, policy.maxDelayMs)
}

/**
 * Shape a delay with the configured jitter mode.
 * - `full`:  `[0, base)` — expected value `base / 2`
 * - `equal`: `[base/2, base)` — expected value `base * 3/4`
 * - `none`:  `base` (deterministic)
 */
export function applyJitter(baseMs: number, mode: JitterMode, rng: () => number): number {
  if (mode === 'none') return baseMs
  const uniform = rng()
  if (mode === 'full') return uniform * baseMs
  return baseMs / 2 + uniform * (baseMs / 2)
}

export interface RetryDelay {
  delayMs: number
  /** `true` when the delay came from a (capped) server Retry-After hint. */
  fromRetryAfter: boolean
}

/**
 * Compute the delay before retry number `retryNumber` after `error`.
 * Server `Retry-After` hints (on `RateLimitError`) are honored and capped;
 * all other retryable errors use jittered exponential backoff.
 */
export function computeRetryDelay(
  policy: ResolvedRetryPolicy,
  error: unknown,
  retryNumber: number,
  rng: () => number
): RetryDelay {
  if (error instanceof RateLimitError && error.retryAfterMs !== undefined) {
    return { delayMs: Math.min(error.retryAfterMs, policy.maxRetryAfterMs), fromRetryAfter: true }
  }
  const base = computeBackoffDelay(policy, retryNumber)
  return { delayMs: applyJitter(base, policy.jitter, rng), fromRetryAfter: false }
}
