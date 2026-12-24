/**
 * Core domain types and the error taxonomy shared by every resilience
 * primitive. Errors carry a stable machine-readable `code` plus a `retryable`
 * flag so that retry, circuit-breaker and failover decisions are data, not
 * string matching.
 */

/** A provider-agnostic chat completion request. */
export interface LLMRequest {
  /** Model identifier used by the {@link Router} to select providers. */
  model: string
  /** Conversation turns, e.g. `[{ role: 'user', content: '...' }]`. */
  messages: { role: string; content: string }[]
  /** Optional sampling budget forwarded to the provider. */
  maxTokens?: number
  /** Optional sampling temperature forwarded to the provider. */
  temperature?: number
  /** Per-request timeout override (milliseconds) used by {@link ResilientClient}. */
  timeoutMs?: number
}

/** A provider-agnostic chat completion response. */
export interface LLMResponse {
  /** Completion text. */
  text: string
  /** Name of the provider that produced the response. */
  provider: string
  /** Model that produced the response. */
  model: string
  /** Token accounting. */
  usage: { inputTokens: number; outputTokens: number }
  /** Provider-reported end-to-end latency in milliseconds. */
  latencyMs: number
}

/**
 * Stable error codes. Every failure surfaced by this library is classified
 * into exactly one of these codes.
 */
export type ErrorCode =
  | 'rate_limit'
  | 'timeout'
  | 'overloaded'
  | 'network'
  | 'server'
  | 'invalid_request'
  | 'canceled'
  | 'unknown'

/**
 * One recorded execution of one provider attempt — success or failure.
 * `ResilientClient.complete` returns the full attempt history as telemetry.
 */
export interface Attempt {
  /** Provider name the attempt was made against. */
  provider: string
  /**
   * 1-based attempt index within the retry sequence for that provider.
   * `0` marks an attempt that never started because the provider's circuit
   * breaker was open.
   */
  attempt: number
  /** Wall-clock duration of the attempt in milliseconds. */
  latencyMs: number
  /** Whether the attempt produced a response. */
  ok: boolean
  /** Classified error code, present iff `ok` is false. */
  errorCode?: ErrorCode
  /** Error message, present iff `ok` is false. */
  error?: string
}

/** Typed failure carrying a stable {@link ErrorCode} and retryability. */
export class ProviderError extends Error {
  /** Stable machine-readable classification. */
  readonly code: ErrorCode
  /** Whether retrying the same provider may plausibly succeed. */
  readonly retryable: boolean
  /** Original underlying error, when available. */
  override readonly cause?: unknown

  constructor(message: string, code: ErrorCode, retryable: boolean, cause?: unknown) {
    super(message)
    this.name = 'ProviderError'
    this.code = code
    this.retryable = retryable
    if (cause !== undefined) this.cause = cause
  }

  /** The provider throttled the request (HTTP 429 or equivalent). Retryable. */
  static rateLimit(message = 'rate limited by provider'): ProviderError {
    return new ProviderError(message, 'rate_limit', true)
  }

  /**
   * The request exceeded its time budget. Not retryable against the same
   * provider — the client fails over instead.
   */
  static timeout(message = 'request timed out'): ProviderError {
    return new ProviderError(message, 'timeout', false)
  }

  /** The provider (or an upstream gateway) is overloaded. Retryable. */
  static overloaded(message = 'provider is overloaded'): ProviderError {
    return new ProviderError(message, 'overloaded', true)
  }

  /** Connection-level failure (DNS, TLS, socket). Retryable. */
  static network(message = 'network error'): ProviderError {
    return new ProviderError(message, 'network', true)
  }

  /** Provider-side failure (HTTP 5xx or equivalent). Retryable. */
  static server(message = 'provider server error'): ProviderError {
    return new ProviderError(message, 'server', true)
  }

  /** The request itself is malformed. Not retryable — fail fast. */
  static invalidRequest(message = 'invalid request'): ProviderError {
    return new ProviderError(message, 'invalid_request', false)
  }

  /** The caller canceled the operation via `AbortSignal`. Not retryable. */
  static canceled(message = 'operation was canceled'): ProviderError {
    return new ProviderError(message, 'canceled', false)
  }
}

/**
 * Maps an HTTP status code to the error taxonomy.
 *
 * - `429` → `rate_limit`
 * - `408` → `timeout`
 * - `400`, `409`, `413`, `422` → `invalid_request`
 * - `500`–`599` → `server`
 * - anything else → `unknown`
 */
export function classifyHttpStatus(status: number): ErrorCode {
  if (status === 429) return 'rate_limit'
  if (status === 408) return 'timeout'
  if (status === 400 || status === 409 || status === 413 || status === 422) {
    return 'invalid_request'
  }
  if (status >= 500 && status <= 599) return 'server'
  return 'unknown'
}
