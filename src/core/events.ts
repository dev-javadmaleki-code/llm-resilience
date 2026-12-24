/**
 * Telemetry event types.
 *
 * Four typed lifecycle hooks (`onRetry`, `onFallback`, `onCooldown`,
 * `onCallFinished`) observe every decision the engine makes. Events are
 * **redaction-safe by construction**: they carry identifiers, statuses,
 * timings and counters — never API keys, `Authorization` headers, or prompt
 * / completion content. Provider error bodies are summarized with truncated
 * messages only.
 */
import { LlmResilienceError, truncate } from './errors.js'

/** Redaction-safe error summary (name, codes, status — truncated message). */
export interface ErrorSummary {
  name: string
  code: string
  message: string
  status?: number
  retryable: boolean
  retryAfterMs?: number
}

export function summarizeError(error: unknown): ErrorSummary {
  if (error instanceof LlmResilienceError) {
    const summary: ErrorSummary = {
      name: error.name,
      code: error.code,
      message: truncate(error.message, 200),
      retryable: error.retryable,
    }
    if ('status' in error && typeof (error as { status?: unknown }).status === 'number') {
      summary.status = (error as { status: number }).status
    }
    if ('retryAfterMs' in error) {
      const retryAfter = (error as { retryAfterMs?: number }).retryAfterMs
      if (retryAfter !== undefined) summary.retryAfterMs = retryAfter
    }
    return summary
  }
  return {
    name: error instanceof Error ? error.name : 'Error',
    code: 'unknown_error',
    message: truncate(error instanceof Error ? error.message : String(error), 200),
    retryable: false,
  }
}

/** An executed attempt failed and the engine scheduled another attempt. */
export interface RetryEvent {
  type: 'retry'
  callId: string
  /** 1-based index of the attempt that failed. */
  attempt: number
  deploymentId: string
  provider: string
  error: ErrorSummary
  /** Delay before the next attempt (ms). `0` for pre-execution skips. */
  nextDelayMs: number
  nextDeploymentId: string | null
  /** Why the engine decided to retry (error class + delay source). */
  reason: string
  at: number
}

/** The engine switched to a different deployment for the next attempt. */
export interface FallbackEvent {
  type: 'fallback'
  callId: string
  fromDeploymentId: string
  fromProvider: string
  toDeploymentId: string
  toProvider: string
  attempt: number
  at: number
}

/** A deployment's circuit breaker opened; it is in cooldown. */
export interface CooldownEvent {
  type: 'cooldown'
  deploymentId: string
  provider: string
  /** Cooldown duration (ms) — the breaker `recoveryTimeoutMs`. */
  durationMs: number
  reason: 'breaker-opened'
  failureRate: number
  windowRequests: number
  at: number
}

/** Terminal event of a logical call (success or failure). */
export interface CallFinishedEvent {
  type: 'call-finished'
  callId: string
  success: boolean
  deploymentId?: string
  provider?: string
  attempts: number
  durationMs: number
  usage?: { inputTokens?: number; outputTokens?: number }
  costUnits?: number
  error?: ErrorSummary
  routing: { mode: string; selectedId: string | null; reason: string }
  at: number
}

export type TelemetryEvent = RetryEvent | FallbackEvent | CooldownEvent | CallFinishedEvent

export interface TelemetryHandlers {
  onRetry?: (event: RetryEvent) => void
  onFallback?: (event: FallbackEvent) => void
  onCooldown?: (event: CooldownEvent) => void
  onCallFinished?: (event: CallFinishedEvent) => void
}
