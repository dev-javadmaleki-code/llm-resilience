/**
 * llm-resilience — provider-independent LLM reliability layer.
 *
 * Routing, retries, circuit breakers, concurrency limits and failover for
 * LLM calls — zero runtime dependencies, provider-agnostic, cancellation-safe.
 *
 * ```ts
 * import { ResilientClient, Router } from 'llm-resilience'
 *
 * const client = new ResilientClient({
 *   router: new Router([{ model: 'gpt-4o', providers: [primary, fallback] }]),
 * })
 *
 * const { text, telemetry } = await client.complete({
 *   model: 'gpt-4o',
 *   messages: [{ role: 'user', content: 'Hello!' }],
 * })
 * ```
 *
 * @packageDocumentation
 */

// Types and error taxonomy
export {
  ProviderError,
  classifyHttpStatus,
  type Attempt,
  type ErrorCode,
  type LLMRequest,
  type LLMResponse,
} from './types.js'

// Retry with exponential backoff and jitter
export {
  applyJitter,
  computeBackoffDelay,
  defaultRetryIf,
  withRetry,
  type RetryOptions,
  type RetryPolicy,
} from './retry.js'

// Circuit breaker
export {
  CircuitBreaker,
  type CircuitBreakerMetrics,
  type CircuitBreakerOptions,
  type CircuitState,
} from './circuit.js'

// Concurrency control
export { RateLimiter, Semaphore, type RateLimiterOptions } from './concurrency.js'

// Timeouts
export { TimeoutError, withTimeout } from './timeout.js'

// Routing
export {
  Router,
  RouterError,
  type LLMProvider,
  type Route,
  type RouteResult,
  type RouterOptions,
} from './router.js'

// The failover pipeline
export {
  ResilientClient,
  asProviderError,
  type BreakerSource,
  type CompleteOptions,
  type CompletionResult,
  type ResilientClientOptions,
  type SemaphoreSource,
  type TelemetryProviderError,
} from './client.js'
