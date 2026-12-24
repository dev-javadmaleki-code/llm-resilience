import { ProviderError } from './types.js'
import type { Attempt, LLMRequest, LLMResponse } from './types.js'
import { CircuitBreaker } from './circuit.js'
import type { CircuitBreakerOptions } from './circuit.js'
import { Semaphore } from './concurrency.js'
import { TimeoutError, withTimeout } from './timeout.js'
import { withRetry } from './retry.js'
import type { RetryPolicy } from './retry.js'
import type { LLMProvider, Router } from './router.js'

/** Where per-provider circuit breakers come from. Maps are filled lazily. */
export type BreakerSource = Map<string, CircuitBreaker> | { get(provider: string): CircuitBreaker }

/** Where per-provider semaphores come from. Maps are filled lazily. */
export type SemaphoreSource = Map<string, Semaphore> | { get(provider: string): Semaphore }

/** Constructor options for {@link ResilientClient}. */
export interface ResilientClientOptions {
  /** Model → provider chain resolution. */
  router: Router
  /** Retry policy applied to every provider. All fields optional. */
  retry?: RetryPolicy
  /** Per-provider circuit breakers. Defaults to a lazily-filled `Map`. */
  breakers?: BreakerSource
  /** Per-provider semaphores. Defaults to a lazily-filled `Map`. */
  concurrency?: SemaphoreSource
  /** Timeout budget per provider (including all its retries). Default `30_000`. */
  defaultTimeoutMs?: number
  /** Options for lazily-created circuit breakers. */
  breakerDefaults?: CircuitBreakerOptions
  /** Concurrency limit for lazily-created semaphores. Default `4`. */
  concurrencyDefault?: number
}

/** Per-call options for {@link ResilientClient.complete}. */
export interface CompleteOptions {
  /** Aborts the call between provider attempts and while awaiting a provider. */
  signal?: AbortSignal
}

/** A {@link ProviderError} carrying the full attempt telemetry of a failed call. */
export type TelemetryProviderError = ProviderError & { telemetry: Attempt[] }

/** Successful completion result: the response plus attempt telemetry. */
export type CompletionResult = LLMResponse & { telemetry: Attempt[] }

/** Converts any thrown value into a {@link ProviderError}. */
export function asProviderError(err: unknown): ProviderError {
  if (err instanceof ProviderError) return err
  if (err instanceof TimeoutError) {
    return new ProviderError(err.message, 'timeout', false, err)
  }
  return new ProviderError(errorMessage(err), 'unknown', true, err)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function withTelemetry(error: ProviderError, telemetry: Attempt[]): TelemetryProviderError {
  const annotated = error as TelemetryProviderError
  annotated.telemetry = telemetry
  return annotated
}

/**
 * The failover pipeline. For every provider in the router's chain:
 *
 * 1. **Circuit breaker** — if open, skip the provider entirely (recorded as
 *    an `overloaded` attempt) and fail over.
 * 2. **Semaphore → timeout → retry → provider** — the call runs under the
 *    provider's concurrency limit; the timeout budget covers the *whole*
 *    retry sequence; retries use exponential backoff with jitter.
 * 3. **Outcome** — success returns the response plus telemetry; failures
 *    count against the breaker. `invalid_request` (a caller bug) and
 *    `canceled` (caller intent) throw immediately; everything else fails
 *    over to the next provider.
 * 4. If every provider is exhausted, the **last** error is rethrown with the
 *    full telemetry attached as `error.telemetry`.
 *
 * A single provider's failure never crashes the loop.
 *
 * @example
 * ```ts
 * const client = new ResilientClient({
 *   router: new Router([{ model: 'gpt-4o', providers: [primary, fallback] }]),
 *   retry: { maxAttempts: 3 },
 * })
 * const { text, telemetry } = await client.complete({
 *   model: 'gpt-4o',
 *   messages: [{ role: 'user', content: 'Hello!' }],
 * })
 * ```
 */
export class ResilientClient {
  private readonly router: Router
  private readonly retryPolicy: RetryPolicy
  private readonly breakerSource: BreakerSource
  private readonly semaphoreSource: SemaphoreSource
  private readonly defaultTimeoutMs: number
  private readonly breakerDefaults: CircuitBreakerOptions
  private readonly concurrencyDefault: number

  constructor(opts: ResilientClientOptions) {
    if (typeof opts !== 'object' || opts === null || typeof opts.router?.route !== 'function') {
      throw new TypeError('opts.router must be a Router instance')
    }
    const defaultTimeoutMs = opts.defaultTimeoutMs ?? 30_000
    if (!Number.isFinite(defaultTimeoutMs) || defaultTimeoutMs <= 0) {
      throw new TypeError(
        `defaultTimeoutMs must be a finite number > 0, received ${defaultTimeoutMs}`
      )
    }
    const concurrencyDefault = opts.concurrencyDefault ?? 4
    if (!Number.isInteger(concurrencyDefault) || concurrencyDefault < 1) {
      throw new TypeError(
        `concurrencyDefault must be an integer >= 1, received ${concurrencyDefault}`
      )
    }
    this.router = opts.router
    this.retryPolicy = opts.retry ?? {}
    this.breakerSource = opts.breakers ?? new Map<string, CircuitBreaker>()
    this.semaphoreSource = opts.concurrency ?? new Map<string, Semaphore>()
    this.defaultTimeoutMs = defaultTimeoutMs
    this.breakerDefaults = opts.breakerDefaults ?? {}
    this.concurrencyDefault = concurrencyDefault
  }

  /**
   * Executes a request through the resilience pipeline and returns the
   * response plus the telemetry of every attempt, on providers that were
   * tried, in order.
   */
  async complete(req: LLMRequest, callOpts: CompleteOptions = {}): Promise<CompletionResult> {
    const signal = callOpts.signal
    if (signal?.aborted) {
      throw withTelemetry(ProviderError.canceled(), [])
    }
    const { providers } = this.router.route(req.model)
    const telemetry: Attempt[] = []
    let lastError: ProviderError | undefined

    for (const provider of providers) {
      if (signal?.aborted) {
        throw withTelemetry(ProviderError.canceled(), telemetry)
      }
      try {
        const response = await this.runProvider(provider, req, signal, telemetry)
        return { ...response, telemetry }
      } catch (err) {
        const error = asProviderError(err)
        lastError = error
        if (error.code === 'invalid_request' || error.code === 'canceled') {
          throw withTelemetry(error, telemetry)
        }
        // retryable exhausted, timeout, overloaded or unknown → fail over
      }
    }

    const terminal =
      lastError ??
      new ProviderError(`no provider available for model "${req.model}"`, 'unknown', false)
    throw withTelemetry(terminal, telemetry)
  }

  private async runProvider(
    provider: LLMProvider,
    req: LLMRequest,
    signal: AbortSignal | undefined,
    telemetry: Attempt[]
  ): Promise<LLMResponse> {
    const breaker = this.breakerFor(provider.name)
    if (!breaker.canExecute()) {
      telemetry.push({
        provider: provider.name,
        attempt: 0,
        latencyMs: 0,
        ok: false,
        errorCode: 'overloaded',
        error: `circuit breaker for "${provider.name}" is open`,
      })
      throw ProviderError.overloaded(`circuit breaker for "${provider.name}" is open`)
    }

    const semaphore = this.semaphoreFor(provider.name)
    const timeoutMs = req.timeoutMs ?? this.defaultTimeoutMs
    const controller = new AbortController()
    const forwardAbort = (): void => {
      controller.abort()
    }
    signal?.addEventListener('abort', forwardAbort, { once: true })

    let attempts = 0
    let recorded = 0
    let sealed = false
    let lastAttemptStartedAt = 0

    const instrumented = async (): Promise<LLMResponse> => {
      attempts++
      lastAttemptStartedAt = Date.now()
      const startedAt = lastAttemptStartedAt
      try {
        const response = await provider.complete(req)
        const latencyMs = Date.now() - startedAt
        if (!sealed) {
          recorded++
          telemetry.push({ provider: provider.name, attempt: attempts, latencyMs, ok: true })
          breaker.recordSuccess()
        }
        return response
      } catch (err) {
        const latencyMs = Date.now() - startedAt
        if (!sealed) {
          recorded++
          const error = asProviderError(err)
          telemetry.push({
            provider: provider.name,
            attempt: attempts,
            latencyMs,
            ok: false,
            errorCode: error.code,
            error: errorMessage(err),
          })
          breaker.recordFailure(err)
        }
        throw err
      }
    }

    try {
      return await semaphore.withLock(() =>
        withTimeout(
          withRetry(instrumented, this.retryPolicy, { signal: controller.signal }),
          timeoutMs,
          `provider "${provider.name}"`,
          controller.signal
        )
      )
    } catch (err) {
      if (err instanceof TimeoutError) {
        sealed = true
        controller.abort() // stop any background retries
        telemetry.push({
          provider: provider.name,
          attempt: recorded + 1,
          latencyMs: timeoutMs,
          ok: false,
          errorCode: 'timeout',
          error: err.message,
        })
        breaker.recordFailure(err)
        throw new ProviderError(err.message, 'timeout', false, err)
      }
      if (err instanceof ProviderError && err.code === 'canceled' && attempts > recorded) {
        sealed = true
        telemetry.push({
          provider: provider.name,
          attempt: attempts,
          latencyMs: Date.now() - lastAttemptStartedAt,
          ok: false,
          errorCode: 'canceled',
          error: err.message,
        })
      }
      throw err
    } finally {
      signal?.removeEventListener('abort', forwardAbort)
    }
  }

  private breakerFor(name: string): CircuitBreaker {
    if (this.breakerSource instanceof Map) {
      let breaker = this.breakerSource.get(name)
      if (breaker === undefined) {
        breaker = new CircuitBreaker(this.breakerDefaults)
        this.breakerSource.set(name, breaker)
      }
      return breaker
    }
    return this.breakerSource.get(name)
  }

  private semaphoreFor(name: string): Semaphore {
    if (this.semaphoreSource instanceof Map) {
      let semaphore = this.semaphoreSource.get(name)
      if (semaphore === undefined) {
        semaphore = new Semaphore(this.concurrencyDefault)
        this.semaphoreSource.set(name, semaphore)
      }
      return semaphore
    }
    return this.semaphoreSource.get(name)
  }
}
