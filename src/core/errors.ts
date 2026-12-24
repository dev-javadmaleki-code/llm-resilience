/**
 * Error taxonomy.
 *
 * Every failure surfaced by this library is an `LlmResilienceError` carrying a
 * stable machine-readable `code`, a `retryable` flag that drives the retry /
 * failover engine, and (where relevant) structured metadata (HTTP status,
 * `Retry-After` hints, per-deployment failure history).
 *
 * The classification contract:
 * - `retryable === true`  → the engine may fail over / retry (subject to the
 *   idempotency policy and retry budget).
 * - `retryable === false` → the logical call fails immediately; failing over
 *   cannot help (bad request, bad credentials, queue overflow, budgets, user
 *   abort). `QueueOverflowError` is the documented exception: it never reaches
 *   a provider, so the orchestrator treats it as a pre-execution skip and may
 *   still fail over to another deployment (no replay risk).
 */
import type { RoutingExplanation } from './types.js'

export type ExpirationReason =
  | 'max-attempts'
  | 'no-eligible'
  | 'retry-budget'
  | 'idempotency'
  | 'deadline'
  | 'non-retryable'

/** Failure record for one deployment within a logical call. */
export interface DeploymentFailure {
  deploymentId: string
  provider: string
  attempts: number
  startedAt: number
  durationMs: number
  code: string
  message: string
  status?: number
  retryable: boolean
  retryAfterMs?: number
  /** `true` when the request never reached the provider (queue overflow, skipped cooldown). */
  preExecution: boolean
}

export class LlmResilienceError extends Error {
  /** Stable machine-readable code, e.g. `rate_limited`. */
  readonly code: string
  /** Whether the retry/failover engine may act on this error. */
  readonly retryable: boolean

  constructor(code: string, message: string, options?: { cause?: unknown; retryable?: boolean }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = new.target.name
    this.code = code
    this.retryable = options?.retryable ?? false
  }
}

/** Base for failures where a retry (same or other deployment) can succeed. */
export class RetryableError extends LlmResilienceError {
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(code, message, { ...options, retryable: true })
  }
}

/** Base for failures where retrying or failing over cannot help. */
export class NonRetryableError extends LlmResilienceError {
  constructor(code: string, message: string, options?: { cause?: unknown }) {
    super(code, message, { ...options, retryable: false })
  }
}

/** Provider answered 429. Carries the (already capped) Retry-After hint. */
export class RateLimitError extends RetryableError {
  readonly status = 429
  readonly retryAfterMs?: number

  constructor(message: string, retryAfterMs?: number, options?: { cause?: unknown }) {
    super('rate_limited', message, options)
    this.retryAfterMs = retryAfterMs
  }
}

/**
 * A deadline or timeout expired. `scope` distinguishes a single in-flight
 * request timeout, a queue wait timeout, and the per-call deadline.
 */
export class TimeoutError extends RetryableError {
  readonly scope: 'request' | 'queue' | 'deadline'

  constructor(scope: 'request' | 'queue' | 'deadline', message: string) {
    super('timeout', message)
    this.scope = scope
  }
}

/** Transport-level failure: connection refused/reset, DNS, TLS, fetch TypeError. */
export class NetworkError extends RetryableError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('network_error', message, options)
  }
}

/** Provider answered with a retryable HTTP status (408/425/500/502/503/504/529...). */
export class RetryableHttpError extends RetryableError {
  readonly status: number
  readonly body?: string

  constructor(message: string, status: number, body?: string, options?: { cause?: unknown }) {
    super('provider_http_retryable', message, options)
    this.status = status
    this.body = body
  }
}

/** Provider answered with a non-retryable HTTP status (400/401/403/404...). */
export class ProviderHttpError extends NonRetryableError {
  readonly status: number
  readonly body?: string

  constructor(message: string, status: number, body?: string, options?: { cause?: unknown }) {
    super('provider_http_non_retryable', message, options)
    this.status = status
    this.body = body
  }
}

/** Response body was not the documented protocol shape (bad JSON, missing fields). */
export class ProviderProtocolError extends NonRetryableError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('provider_protocol', message, options)
  }
}

/** The provider's waiting room was full; the request was never sent. */
export class QueueOverflowError extends NonRetryableError {
  readonly provider: string

  constructor(message: string, provider: string) {
    super('queue_overflow', message)
    this.provider = provider
  }
}

/** A configured budget (cost or retry) was exhausted. */
export class BudgetExceededError extends NonRetryableError {
  readonly budget: 'cost' | 'retry'
  readonly limit: number
  readonly used: number

  constructor(budget: 'cost' | 'retry', message: string, limit: number, used: number) {
    super('budget_exceeded', message)
    this.budget = budget
    this.limit = limit
    this.used = used
  }
}

/** The caller aborted the logical call via `AbortSignal`. */
export class RequestAbortedError extends NonRetryableError {
  constructor(message: string, options?: { cause?: unknown }) {
    super('aborted', message, options)
  }
}

/** Invalid client configuration (duplicate ids, out-of-range thresholds...). */
export class ConfigError extends NonRetryableError {
  constructor(message: string) {
    super('invalid_config', message)
  }
}

/** The client was closed via `close()` and can no longer serve calls. */
export class ClientClosedError extends NonRetryableError {
  constructor() {
    super('client_closed', 'client was closed')
  }
}

/**
 * Final error of a logical call: every attempt failed or no attempt was
 * possible. Carries the full per-deployment failure history plus why the
 * engine stopped (attempt cap, budget, deadline, idempotency policy).
 */
export class AllDeploymentsFailedError extends LlmResilienceError {
  readonly failures: readonly DeploymentFailure[]
  readonly reason: ExpirationReason
  readonly attempts: number
  readonly explanation?: RoutingExplanation

  constructor(
    reason: ExpirationReason,
    message: string,
    failures: readonly DeploymentFailure[],
    attempts: number,
    explanation?: RoutingExplanation
  ) {
    super('all_deployments_failed', message)
    this.failures = failures
    this.reason = reason
    this.attempts = attempts
    this.explanation = explanation
  }
}

export function isLlmError(error: unknown): error is LlmResilienceError {
  return error instanceof LlmResilienceError
}

/** Truncate free-form text so provider payloads never bloat errors or events. */
export function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}… [truncated]` : text
}
