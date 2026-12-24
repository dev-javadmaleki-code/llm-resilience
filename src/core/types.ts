/**
 * Public configuration and domain types.
 *
 * This module is the dependency root of the type graph: it imports nothing
 * from other source files, so every component (router, breaker, queue,
 * retry, budgets, orchestrator, adapters) can build on it without cycles.
 */

/* ------------------------------------------------------------------ *
 * Chat domain
 * ------------------------------------------------------------------ */

export type ChatRole = 'system' | 'user' | 'assistant'

export interface ChatMessage {
  role: ChatRole
  content: string
}

/** Provider-neutral chat request. Adapters translate to each wire protocol. */
export interface ChatRequest {
  messages: ChatMessage[]
  maxTokens?: number
  temperature?: number
}

export interface ChatUsage {
  inputTokens?: number
  outputTokens?: number
}

/* ------------------------------------------------------------------ *
 * Routing
 * ------------------------------------------------------------------ */

export type RoutingMode = 'weighted' | 'latency' | 'cost' | 'fixed' | 'round-robin'

/**
 * How the chosen jitter mode shapes a backoff delay `base` (see docs/DECISIONS.md):
 * - `full`:  uniform in `[0, base)` — strongest de-correlation, highest variance.
 * - `equal`:  uniform in `[base/2, base)` — "equal jitter", halves variance
 *    while keeping the expected value at `base * 3/4`.
 * - `none`:   exactly `base` — deterministic, for tests and reproducible runs.
 */
export type JitterMode = 'full' | 'equal' | 'none'

/**
 * Replay-safety classification of a logical call. Retries are only issued
 * when the policy explicitly marks the call `safe` (no side effects) or
 * `replayable` (side effects acceptable / provider deduplicates).
 * The default `unknown` never retries after the request has been sent.
 */
export type IdempotencyMode = 'safe' | 'replayable' | 'unknown'

/** Circuit-breaker state of a deployment. */
export type BreakerState = 'closed' | 'open' | 'half-open'

/**
 * User-provided cost table for one deployment, in **abstract units**.
 * The library never hardcodes provider prices and never verifies these
 * numbers — you decide the unit (credits, milli-dollars, tokens, ...).
 * A deployment without a cost table is treated as zero-cost for budgets
 * and is ranked last ("unknown") by cost-aware routing.
 */
export interface CostTable {
  /** Cost units charged per 1,000,000 input tokens. */
  inputPerMillionTokens: number
  /** Cost units charged per 1,000,000 output tokens. */
  outputPerMillionTokens: number
  /** Default input-token estimate when a call supplies none (budgets). */
  typicalInputTokens?: number
  /** Default output-token estimate when a call supplies none (budgets). */
  typicalOutputTokens?: number
}

/** One provider endpoint the client can route to. */
export interface DeploymentConfig {
  /** Unique identifier used in routing, telemetry and errors. */
  id: string
  /** Protection-domain label (concurrency limits are enforced per provider). */
  provider: string
  /** Wire protocol this deployment speaks. */
  adapter: 'openai' | 'anthropic' | 'gemini'
  /** API root, e.g. `https://api.openai.com/v1`. Adapters append the path. */
  baseUrl: string
  model: string
  /** Credential sent per the adapter's scheme. Never logged, never in events. */
  apiKey: string
  /** Extra headers merged after the protocol headers (same redaction rules). */
  headers?: Record<string, string>
  /** Relative selection weight for `weighted` routing. Default 1, must be >= 0. */
  weight?: number
  /** Per-attempt timeout override (ms). Defaults to `policies.attemptTimeoutMs`. */
  timeoutMs?: number
  /** Optional user-provided cost table (abstract units). */
  cost?: CostTable
}

/* ------------------------------------------------------------------ *
 * Policies
 * ------------------------------------------------------------------ */

export interface RoutingPolicy {
  /**
   * Selection strategy. Default `weighted`.
   * `fixed` pins `pinDeploymentId`; `round-robin` rotates in configured order;
   * both are deterministic for testing.
   */
  mode?: RoutingMode
  /**
   * Latency-EMA smoothing factor `alpha` (0 < alpha <= 1). Default 0.3.
   * Update rule: `ema = ema_prev + alpha * (latency - ema_prev)`.
   * Higher alpha reacts faster to fresh samples but is noisier.
   */
  latencyAlpha?: number
  /** Seed EMA (ms) for deployments with no recorded latency. Default 250. */
  initialLatencyMs?: number
  /** Seed for the router RNG (mulberry32). When set, weighted routing is deterministic. */
  seed?: number
  /** Deployment id selected by `fixed` mode. Defaults to the first deployment. */
  pinDeploymentId?: string
}

export interface RetryPolicy {
  /** Max total attempts per logical call across all deployments. Default 3. */
  maxAttempts?: number
  /**
   * Max attempts per single deployment per logical call. Default 1 —
   * the loop-prevention guarantee ("each deployment at most once per call").
   * Raise it deliberately to opt into classic same-deployment retry.
   */
  maxAttemptsPerDeployment?: number
  /** Backoff base delay (ms) before the first retry. Default 500. */
  initialDelayMs?: number
  /** Upper bound for any computed backoff delay (ms). Default 8000. */
  maxDelayMs?: number
  /** Exponential factor. Default 2. */
  backoffMultiplier?: number
  /** Jitter mode applied to computed backoff. Default `full`. */
  jitter?: JitterMode
  /**
   * HTTP statuses classified retryable. Default `[408, 425, 429, 500, 502, 503, 504, 529]`.
   * 400/401/403 are intentionally absent (see README "Error classification").
   */
  retryableStatuses?: number[]
  /** Upper cap for server-provided `Retry-After` (ms). Default 60000. */
  maxRetryAfterMs?: number
  /** Default per-call deadline (ms). Can be overridden per call. No default. */
  deadlineMs?: number
}

export interface BreakerPolicy {
  /** Failure rate in [0, 1] that trips the breaker. Default 0.5. */
  failureRateThreshold?: number
  /** Min requests inside the rolling window before the rate is evaluated. Default 10. */
  minimumThroughput?: number
  /** Sliding window length (ms). Default 60000. */
  rollingWindowMs?: number
  /** Cooldown: time in `open` before transitioning to `half-open`. Default 30000. */
  recoveryTimeoutMs?: number
  /** Max concurrent probe requests allowed while `half-open`. Default 1. */
  halfOpenMaxConcurrentProbes?: number
  /** Disable breakers entirely (all states reported `closed`). Default false. */
  disabled?: boolean
}

export interface ProviderQueueConfig {
  /** Max in-flight requests for the provider. Default 8. */
  concurrency?: number
  /** Max requests waiting for a slot. 0 rejects immediately when busy. Default 100. */
  capacity?: number
  /** Max time a request may wait in queue (ms). Default 10000. */
  queueTimeoutMs?: number
  /**
   * Priority-aging interval (ms). A queued request's effective priority
   * improves by one level per elapsed `agingStepMs`, guaranteeing no
   * starvation. Default 1000. See docs/DECISIONS.md.
   */
  agingStepMs?: number
}

export interface QueuePolicy extends ProviderQueueConfig {
  /** Per-provider overrides, keyed by `DeploymentConfig.provider`. */
  providers?: Record<string, ProviderQueueConfig>
}

export interface CostBudgetConfig {
  /** Max abstract cost units per window. */
  limitUnits: number
  /** Window length (ms). Default 60000. */
  windowMs?: number
}

export interface RetryBudgetConfig {
  /** Max retry attempts (attempts after the first) per window, across all calls. */
  maxRetries: number
  /** Window length (ms). Default 60000. */
  windowMs?: number
}

export interface BudgetPolicy {
  cost?: CostBudgetConfig
  retry?: RetryBudgetConfig
}

/* ------------------------------------------------------------------ *
 * Client options & results
 * ------------------------------------------------------------------ */

export interface CallOptions {
  /**
   * Replay-safety declaration for THIS call. Retries (after a sent request)
   * require `safe` or `replayable`; the default `unknown` fails fast.
   */
  idempotency?: IdempotencyMode
  /** Queue priority, 0 = highest. Default 0. */
  priority?: number
  /** Total deadline for the whole logical call (ms), across all attempts. */
  deadlineMs?: number
  /** Per-attempt timeout override (ms). */
  attemptTimeoutMs?: number
  /** Aborts the logical call: cancels queue waits, sleeps and in-flight requests. */
  signal?: AbortSignal
  /** Per-call routing-mode override. */
  routingMode?: RoutingMode
  /** Input-token estimate for cost budgets when the deployment table has no typical. */
  estimatedInputTokens?: number
  /** Output-token estimate for cost budgets. */
  estimatedOutputTokens?: number
  /** Correlation id echoed in every telemetry event of this call. */
  callId?: string
}

export interface ChatResult {
  text: string
  deploymentId: string
  provider: string
  model: string
  attempts: number
  durationMs: number
  usage?: ChatUsage
  /** Cost units consumed by the successful attempt (only if a cost table exists). */
  costUnits?: number
  /** Raw parsed provider response (already JSON-parsed; protocol-specific shape). */
  raw: unknown
}

export interface RoutingCandidateInfo {
  id: string
  provider: string
  weight: number
  /** Current latency EMA in ms, or `null` when never measured. */
  emaLatencyMs: number | null
  /** Estimated cost units for a typical call, or `null` when no cost table. */
  costUnits: number | null
  breakerState: BreakerState
  eligible: boolean
  excludedReason?: string
}

/** Why a deployment was (not) chosen — human-readable and machine-usable. */
export interface RoutingExplanation {
  mode: RoutingMode
  selectedId: string | null
  reason: string
  candidates: RoutingCandidateInfo[]
  at: number
}

export interface BreakerSnapshot {
  state: BreakerState
  failureRate: number
  requests: number
  failures: number
  successes: number
  inFlightProbes: number
  openedAt: number | null
  nextHalfOpenAt: number | null
}

export interface QueueSnapshot {
  provider: string
  running: number
  queued: number
  capacity: number
  totalAcquired: number
  totalRejected: number
  totalQueueTimeouts: number
  totalAborts: number
  highWaterMark: number
  totalWaitMs: number
}

export interface BudgetSnapshot {
  cost: { windowStart: number; windowMs: number; limitUnits: number; spentUnits: number } | null
  retry: { windowStart: number; windowMs: number; maxRetries: number; used: number } | null
}

/** The reliable client returned by {@link createReliableClient}. */
export interface ReliableClient {
  /** Execute a chat completion with routing, retries, budgets and failover. */
  chat(request: ChatRequest, options?: CallOptions): Promise<ChatResult>
  /** Dry-run the router: who *would* be selected now, and why. */
  explainRouting(options?: { routingMode?: RoutingMode }): RoutingExplanation
  breakerSnapshot(): Record<string, BreakerSnapshot>
  queueSnapshot(): Record<string, QueueSnapshot>
  budgetSnapshot(): BudgetSnapshot
  /** Reject queued waiters and mark the client unusable. Idempotent. */
  close(): void
}

/* ------------------------------------------------------------------ *
 * Resolved internal shapes
 * ------------------------------------------------------------------ */

/** A validated deployment configuration as used internally. */
export interface ResolvedDeployment {
  readonly id: string
  readonly provider: string
  readonly adapter: DeploymentConfig['adapter']
  readonly baseUrl: string
  readonly model: string
  readonly apiKey: string
  readonly headers: Readonly<Record<string, string>>
  readonly weight: number
  readonly timeoutMs: number | null
  readonly cost: CostTable | null
}
