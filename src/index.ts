/**
 * llm-resilience — provider-independent LLM reliability layer.
 *
 * Routing, retries, circuit breakers, concurrency limits and failover for
 * LLM calls — zero runtime dependencies, provider-agnostic, cancellation-safe.
 *
 * The primary interface is {@link createReliableClient}: declare deployments
 * and policies, get one reliable chat call with routing, retry budgets,
 * circuit breakers, per-provider queues and cost tracking.
 *
 * ```ts
 * import { createReliableClient, createOpenAIAdapter } from 'llm-resilience'
 *
 * const client = createReliableClient({
 *   deployments: [
 *     { id: 'primary', adapter: createOpenAIAdapter({ apiKey: KEY }), weight: 3 },
 *     { id: 'fallback', adapter: createAnthropicAdapter({ apiKey: KEY }), weight: 1 },
 *   ],
 *   policies: { routing: { mode: 'weighted' }, retry: { maxAttempts: 3 } },
 * })
 *
 * const result = await client.chat({ messages: [{ role: 'user', content: 'Hello!' }] })
 * ```
 *
 * The lower-level building blocks (`withRetry`, `ManualCircuitBreaker`,
 * `withTimeout`, `Router`, `RateLimiter`, `Semaphore`) remain exported for
 * composing custom pipelines.
 *
 * @packageDocumentation
 */

// ── Primary API: the reliable client ────────────────────────────────────────

// Orchestrator: one call with routing, retries, breakers, queues, budgets
export { createReliableClient, validateClientConfig } from './core/orchestrator.js'
export type { ClientPolicies, ReliableClientConfig } from './core/orchestrator.js'

// Complete error taxonomy thrown by the reliable client
export {
  AllDeploymentsFailedError,
  BudgetExceededError,
  ClientClosedError,
  ConfigError,
  LlmResilienceError,
  NetworkError,
  NonRetryableError,
  ProviderHttpError,
  ProviderProtocolError,
  QueueOverflowError,
  RateLimitError,
  RequestAbortedError,
  RetryableError,
  RetryableHttpError,
  TimeoutError,
  isLlmError,
} from './core/errors.js'
export type { DeploymentFailure } from './core/errors.js'

// Reliable-core machinery (usable standalone)
export { CircuitBreaker } from './core/breaker.js'
export type { BreakerOptions, BreakerStateChangeEvent, BreakerTicket } from './core/breaker.js'
export { SemaphoreLimiter } from './core/queue.js'
export type { LimiterOptions, RunOptions } from './core/queue.js'
export { CostBudget, RetryBudget, actualCostUnits, estimateCostUnits } from './core/budget.js'
export { defaultTimeSource } from './core/time.js'
export type { TimeSource } from './core/time.js'

// Telemetry lifecycle events
export type {
  CallFinishedEvent,
  CooldownEvent,
  ErrorSummary,
  FallbackEvent,
  RetryEvent,
  TelemetryEvent,
  TelemetryHandlers,
} from './core/events.js'

// Provider adapters
export { createAnthropicAdapter } from './adapters/anthropic.js'
export { createGeminiAdapter } from './adapters/gemini.js'
export { createOpenAIAdapter } from './adapters/openai.js'
export { createAdapter } from './adapters/index.js'
export type { AdapterOptions, AdapterResult, ProviderAdapter } from './adapters/types.js'
export {
  classifyTransportError,
  httpErrorFromResponse,
  isRetryableStatus,
  parseJsonBody,
  parseRetryAfter,
} from './adapters/http.js'
export { fetchTransport } from './adapters/transport.js'
export type { Transport, TransportRequest, TransportResponse } from './adapters/transport.js'

// Configurations accepted by createReliableClient
export type {
  BreakerPolicy,
  BreakerState,
  BudgetPolicy,
  CallOptions,
  ChatMessage,
  ChatRequest,
  ChatResult,
  ChatRole,
  ChatUsage,
  CostBudgetConfig,
  CostTable,
  DeploymentConfig,
  IdempotencyMode,
  JitterMode,
  ProviderQueueConfig,
  QueuePolicy,
  ReliableClient,
  ResolvedDeployment,
  RetryBudgetConfig,
  RoutingCandidateInfo,
  RoutingExplanation,
  RoutingMode,
  RoutingPolicy,
} from './core/types.js'

// ── Low-level building blocks ───────────────────────────────────────────────

// Types and error classification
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

// Circuit breaker (manual state machine: canExecute/onSuccess/onFailure).
// Named ManualCircuitBreaker at the package surface; the orchestrator's
// integrated breaker is exported above as CircuitBreaker.
export {
  CircuitBreaker as ManualCircuitBreaker,
  type CircuitBreakerMetrics,
  type CircuitBreakerOptions,
  type CircuitState,
} from './circuit.js'

// Concurrency control
export { RateLimiter, Semaphore, type RateLimiterOptions } from './concurrency.js'

// Timeouts
export { TimeoutError as OperationTimeoutError, withTimeout } from './timeout.js'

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
