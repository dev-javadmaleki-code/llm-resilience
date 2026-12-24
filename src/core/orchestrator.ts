/**
 * Orchestration: `createReliableClient`.
 *
 * Coordinates the full lifecycle of one logical call:
 *
 * 1. **Admission** — the call's estimated cost must fit the cost budget
 *    (user-provided cost tables, abstract units).
 * 2. **Loop** (bounded by `maxAttempts` and the call deadline):
 *    a. route (weighted / latency EMA / cost / fixed / round-robin) with
 *       exclusions for already-tried deployments and breakers in cooldown;
 *    b. retry gates — an *executed* retry requires an explicit idempotency
 *       declaration and a retry-budget token; pre-execution skips (queue
 *       full / queue timeout) fail over freely because no request was sent;
 *    c. exponential backoff with jitter (server `Retry-After` honored,
 *       capped, without jitter);
 *    d. circuit-breaker ticket (half-open probes are counted);
 *    e. execute through the provider's per-provider concurrency limiter with
 *       an attempt timeout derived from `min(attemptTimeout, deadline left)`;
 *    f. classify the outcome: success records latency EMA + breaker success
 *       + actual cost; a retryable failure records a breaker failure and
 *       loops; a non-retryable failure aborts the call immediately.
 * 3. **Terminal state** — either a `ChatResult` or `AllDeploymentsFailedError`
 *    carrying the per-deployment failure history.
 *
 * Telemetry hooks (`onRetry`, `onFallback`, `onCooldown`, `onCallFinished`)
 * fire at each decision point; events never contain credentials or prompt
 * content.
 */
import {
  AllDeploymentsFailedError,
  BudgetExceededError,
  ClientClosedError,
  ConfigError,
  LlmResilienceError,
  NonRetryableError,
  QueueOverflowError,
  RateLimitError,
  RequestAbortedError,
  TimeoutError,
  truncate,
} from './errors.js'
import type { DeploymentFailure, ExpirationReason } from './errors.js'
import type { TelemetryHandlers, ErrorSummary } from './events.js'
import { summarizeError } from './events.js'
import { CircuitBreaker } from './breaker.js'
import { CostBudget, RetryBudget, actualCostUnits, estimateCostUnits } from './budget.js'
import { Router, resolveRoutingPolicy } from './router.js'
import { createRng } from './rng.js'
import { computeRetryDelay, resolveRetryPolicy } from './retry.js'
import type { ResolvedRetryPolicy } from './retry.js'
import { SemaphoreLimiter } from './queue.js'
import { defaultTimeSource } from './time.js'
import type { TimeSource } from './time.js'
import type {
  BreakerPolicy,
  BreakerSnapshot,
  BudgetPolicy,
  BudgetSnapshot,
  CallOptions,
  ChatRequest,
  ChatResult,
  DeploymentConfig,
  QueuePolicy,
  QueueSnapshot,
  ReliableClient,
  ResolvedDeployment,
  RetryPolicy,
  RoutingExplanation,
  RoutingPolicy,
  RoutingMode,
} from './types.js'
import { createAdapter } from '../adapters/index.js'
import { fetchTransport } from '../adapters/transport.js'
import type { AdapterOptions, AdapterResult, ProviderAdapter } from '../adapters/types.js'
import type { Transport } from '../adapters/transport.js'

export interface ClientPolicies {
  routing?: RoutingPolicy
  retry?: RetryPolicy
  breaker?: BreakerPolicy
  queue?: QueuePolicy
  budget?: BudgetPolicy
  /** Default per-attempt timeout (ms). Default 60000. */
  attemptTimeoutMs?: number
  telemetry?: TelemetryHandlers
}

export interface ReliableClientConfig {
  deployments: DeploymentConfig[]
  policies?: ClientPolicies
  /** Injectable clock; defaults to `Date.now()` + native timers. */
  time?: TimeSource
  /** Injectable RNG (used for weighted routing + jitter). */
  rng?: () => number
  /** Injectable fetch-like transport. Defaults to native `fetch`. */
  transport?: Transport
}

const DEFAULT_ATTEMPT_TIMEOUT_MS = 60_000

function assert(condition: boolean, message: string): void {
  if (!condition) throw new ConfigError(message)
}

export function validateClientConfig(config: ReliableClientConfig): void {
  assert(
    Array.isArray(config.deployments) && config.deployments.length > 0,
    'at least one deployment is required'
  )
  const ids = new Set<string>()
  for (const deployment of config.deployments) {
    assert(
      typeof deployment.id === 'string' && deployment.id !== '',
      'deployment.id must be a non-empty string'
    )
    assert(!ids.has(deployment.id), `duplicate deployment id "${deployment.id}"`)
    ids.add(deployment.id)
    assert(
      deployment.adapter === 'openai' ||
        deployment.adapter === 'anthropic' ||
        deployment.adapter === 'gemini',
      `deployment "${deployment.id}": adapter must be "openai", "anthropic" or "gemini"`
    )
    assert(
      typeof deployment.provider === 'string' && deployment.provider !== '',
      `deployment "${deployment.id}": provider must be a non-empty string`
    )
    assert(
      typeof deployment.baseUrl === 'string' && /^https?:\/\//.test(deployment.baseUrl),
      `deployment "${deployment.id}": baseUrl must be an http(s) URL`
    )
    assert(
      typeof deployment.model === 'string' && deployment.model !== '',
      `deployment "${deployment.id}": model must be a non-empty string`
    )
    assert(
      typeof deployment.apiKey === 'string',
      `deployment "${deployment.id}": apiKey must be a string (may be empty for keyless gateways)`
    )
    if (deployment.weight !== undefined) {
      assert(deployment.weight >= 0, `deployment "${deployment.id}": weight must be >= 0`)
    }
    if (deployment.timeoutMs !== undefined) {
      assert(deployment.timeoutMs > 0, `deployment "${deployment.id}": timeoutMs must be > 0`)
    }
    if (deployment.cost !== undefined) {
      const cost = deployment.cost
      assert(
        cost.inputPerMillionTokens >= 0 && cost.outputPerMillionTokens >= 0,
        `deployment "${deployment.id}": cost table values must be >= 0`
      )
      if (cost.typicalInputTokens !== undefined) {
        assert(
          cost.typicalInputTokens >= 0,
          `deployment "${deployment.id}": typicalInputTokens must be >= 0`
        )
      }
      if (cost.typicalOutputTokens !== undefined) {
        assert(
          cost.typicalOutputTokens >= 0,
          `deployment "${deployment.id}": typicalOutputTokens must be >= 0`
        )
      }
    }
  }

  const policies = config.policies ?? {}
  const routing = policies.routing ?? {}
  const validModes: RoutingMode[] = ['weighted', 'latency', 'cost', 'fixed', 'round-robin']
  assert(
    validModes.includes(routing.mode ?? 'weighted'),
    `policies.routing.mode must be one of ${validModes.join(', ')}`
  )
  if (routing.latencyAlpha !== undefined) {
    assert(
      routing.latencyAlpha > 0 && routing.latencyAlpha <= 1,
      'policies.routing.latencyAlpha must be in (0, 1]'
    )
  }
  if (routing.initialLatencyMs !== undefined) {
    assert(routing.initialLatencyMs >= 0, 'policies.routing.initialLatencyMs must be >= 0')
  }
  if (routing.pinDeploymentId !== undefined) {
    assert(
      ids.has(routing.pinDeploymentId),
      `policies.routing.pinDeploymentId "${routing.pinDeploymentId}" is not a configured deployment`
    )
  }

  const retry = policies.retry ?? {}
  if (retry.maxAttempts !== undefined)
    assert(retry.maxAttempts >= 1, 'policies.retry.maxAttempts must be >= 1')
  if (retry.maxAttemptsPerDeployment !== undefined) {
    assert(
      retry.maxAttemptsPerDeployment >= 1,
      'policies.retry.maxAttemptsPerDeployment must be >= 1'
    )
  }
  if (retry.initialDelayMs !== undefined)
    assert(retry.initialDelayMs >= 0, 'policies.retry.initialDelayMs must be >= 0')
  if (retry.maxDelayMs !== undefined)
    assert(retry.maxDelayMs >= 0, 'policies.retry.maxDelayMs must be >= 0')
  if (retry.initialDelayMs !== undefined && retry.maxDelayMs !== undefined) {
    assert(
      retry.maxDelayMs >= retry.initialDelayMs,
      'policies.retry.maxDelayMs must be >= initialDelayMs'
    )
  }
  if (retry.backoffMultiplier !== undefined) {
    assert(retry.backoffMultiplier >= 1, 'policies.retry.backoffMultiplier must be >= 1')
  }
  if (retry.jitter !== undefined) {
    assert(
      ['full', 'equal', 'none'].includes(retry.jitter),
      'policies.retry.jitter must be "full", "equal" or "none"'
    )
  }
  if (retry.retryableStatuses !== undefined) {
    assert(
      Array.isArray(retry.retryableStatuses),
      'policies.retry.retryableStatuses must be an array'
    )
    for (const status of retry.retryableStatuses) {
      assert(
        Number.isInteger(status) && status >= 400 && status <= 599,
        `policies.retry.retryableStatuses: invalid status ${String(status)}`
      )
    }
  }
  if (retry.maxRetryAfterMs !== undefined)
    assert(retry.maxRetryAfterMs >= 0, 'policies.retry.maxRetryAfterMs must be >= 0')
  if (retry.deadlineMs !== undefined)
    assert(retry.deadlineMs > 0, 'policies.retry.deadlineMs must be > 0')

  const breaker = policies.breaker ?? {}
  if (breaker.failureRateThreshold !== undefined) {
    assert(
      breaker.failureRateThreshold >= 0 && breaker.failureRateThreshold <= 1,
      'policies.breaker.failureRateThreshold must be in [0, 1]'
    )
  }
  if (breaker.minimumThroughput !== undefined)
    assert(breaker.minimumThroughput >= 1, 'policies.breaker.minimumThroughput must be >= 1')
  if (breaker.rollingWindowMs !== undefined)
    assert(breaker.rollingWindowMs > 0, 'policies.breaker.rollingWindowMs must be > 0')
  if (breaker.recoveryTimeoutMs !== undefined)
    assert(breaker.recoveryTimeoutMs >= 0, 'policies.breaker.recoveryTimeoutMs must be >= 0')
  if (breaker.halfOpenMaxConcurrentProbes !== undefined) {
    assert(
      breaker.halfOpenMaxConcurrentProbes >= 1,
      'policies.breaker.halfOpenMaxConcurrentProbes must be >= 1'
    )
  }

  const queue = policies.queue ?? {}
  validateQueueConfig(queue, 'policies.queue')
  for (const [provider, providerConfig] of Object.entries(queue.providers ?? {})) {
    validateQueueConfig(providerConfig, `policies.queue.providers["${provider}"]`)
  }

  const budget = policies.budget ?? {}
  if (budget.cost !== undefined) {
    assert(budget.cost.limitUnits >= 0, 'policies.budget.cost.limitUnits must be >= 0')
    assert(
      budget.cost.windowMs === undefined || budget.cost.windowMs > 0,
      'policies.budget.cost.windowMs must be > 0'
    )
  }
  if (budget.retry !== undefined) {
    assert(budget.retry.maxRetries >= 0, 'policies.budget.retry.maxRetries must be >= 0')
    assert(
      budget.retry.windowMs === undefined || budget.retry.windowMs > 0,
      'policies.budget.retry.windowMs must be > 0'
    )
  }

  if (policies.attemptTimeoutMs !== undefined) {
    assert(policies.attemptTimeoutMs > 0, 'policies.attemptTimeoutMs must be > 0')
  }
}

function validateQueueConfig(config: QueuePolicy, at: string): void {
  if (config.concurrency !== undefined)
    assert(config.concurrency >= 1, `${at}.concurrency must be >= 1`)
  if (config.capacity !== undefined) assert(config.capacity >= 0, `${at}.capacity must be >= 0`)
  if (config.queueTimeoutMs !== undefined)
    assert(config.queueTimeoutMs > 0, `${at}.queueTimeoutMs must be > 0`)
  if (config.agingStepMs !== undefined)
    assert(config.agingStepMs > 0, `${at}.agingStepMs must be > 0`)
}

function validateChatRequest(request: ChatRequest): void {
  assert(
    Array.isArray(request.messages) && request.messages.length > 0,
    'request.messages must be a non-empty array'
  )
  for (const message of request.messages) {
    assert(
      message.role === 'system' || message.role === 'user' || message.role === 'assistant',
      `request.messages: invalid role "${String(message.role)}"`
    )
    assert(typeof message.content === 'string', 'request.messages: content must be a string')
  }
  if (request.maxTokens !== undefined)
    assert(request.maxTokens >= 1, 'request.maxTokens must be >= 1')
  if (request.temperature !== undefined) {
    assert(
      request.temperature >= 0 && request.temperature <= 2,
      'request.temperature must be in [0, 2]'
    )
  }
}

function resolveDeployments(deployments: readonly DeploymentConfig[]): ResolvedDeployment[] {
  return deployments.map((deployment) => ({
    id: deployment.id,
    provider: deployment.provider,
    adapter: deployment.adapter,
    baseUrl: deployment.baseUrl,
    model: deployment.model,
    apiKey: deployment.apiKey,
    headers: Object.freeze({ ...(deployment.headers ?? {}) }),
    weight: deployment.weight ?? 1,
    timeoutMs: deployment.timeoutMs ?? null,
    cost: deployment.cost ?? null,
  }))
}

function statusOf(error: LlmResilienceError): number | undefined {
  if ('status' in error && typeof (error as { status?: unknown }).status === 'number') {
    return (error as { status: number }).status
  }
  return undefined
}

function retryAfterOf(error: LlmResilienceError): number | undefined {
  if (error instanceof RateLimitError) return error.retryAfterMs
  return undefined
}

export function createReliableClient(config: ReliableClientConfig): ReliableClient {
  validateClientConfig(config)
  const policies = config.policies ?? {}
  const time = config.time ?? defaultTimeSource
  const rng =
    policies.routing?.seed !== undefined
      ? createRng(policies.routing.seed)
      : (config.rng ?? Math.random)
  const retryPolicy: ResolvedRetryPolicy = resolveRetryPolicy(policies.retry)
  const telemetry: TelemetryHandlers = policies.telemetry ?? {}
  const deployments = resolveDeployments(config.deployments)

  const breakerOptions = {
    failureRateThreshold: policies.breaker?.failureRateThreshold ?? 0.5,
    minimumThroughput: policies.breaker?.minimumThroughput ?? 10,
    rollingWindowMs: policies.breaker?.rollingWindowMs ?? 60_000,
    recoveryTimeoutMs: policies.breaker?.recoveryTimeoutMs ?? 30_000,
    halfOpenMaxConcurrentProbes: policies.breaker?.halfOpenMaxConcurrentProbes ?? 1,
    disabled: policies.breaker?.disabled ?? false,
    time,
  }

  const breakers = new Map<string, CircuitBreaker>()
  const providerOf = new Map<string, string>(deployments.map((d) => [d.id, d.provider]))
  for (const deployment of deployments) {
    breakers.set(
      deployment.id,
      new CircuitBreaker(deployment.id, {
        ...breakerOptions,
        onStateChange: (event) => {
          if (event.to === 'open') {
            telemetry.onCooldown?.({
              type: 'cooldown',
              deploymentId: deployment.id,
              provider: providerOf.get(deployment.id) ?? deployment.provider,
              durationMs: breakerOptions.recoveryTimeoutMs,
              reason: 'breaker-opened',
              failureRate: event.failureRate,
              windowRequests: event.windowRequests,
              at: event.at,
            })
          }
        },
      })
    )
  }

  const limiters = new Map<string, SemaphoreLimiter>()
  const queueDefaults = {
    concurrency: policies.queue?.concurrency ?? 8,
    capacity: policies.queue?.capacity ?? 100,
    queueTimeoutMs: policies.queue?.queueTimeoutMs ?? 10_000,
    agingStepMs: policies.queue?.agingStepMs ?? 1000,
  }
  for (const provider of new Set(deployments.map((d) => d.provider))) {
    const override = policies.queue?.providers?.[provider] ?? {}
    limiters.set(
      provider,
      new SemaphoreLimiter(provider, {
        concurrency: override.concurrency ?? queueDefaults.concurrency,
        capacity: override.capacity ?? queueDefaults.capacity,
        queueTimeoutMs: override.queueTimeoutMs ?? queueDefaults.queueTimeoutMs,
        agingStepMs: override.agingStepMs ?? queueDefaults.agingStepMs,
        time,
      })
    )
  }

  const router = new Router({
    deployments,
    policy: resolveRoutingPolicy(deployments, policies.routing),
    rng,
    time,
    breakerState: (id) => breakers.get(id)?.snapshot().state ?? 'closed',
  })

  const costBudget =
    policies.budget?.cost !== undefined
      ? new CostBudget(
          {
            limitUnits: policies.budget.cost.limitUnits,
            windowMs: policies.budget.cost.windowMs ?? 60_000,
          },
          time
        )
      : null
  const retryBudget =
    policies.budget?.retry !== undefined
      ? new RetryBudget(
          {
            maxRetries: policies.budget.retry.maxRetries,
            windowMs: policies.budget.retry.windowMs ?? 60_000,
          },
          time
        )
      : null

  const adapterOptions: AdapterOptions = {
    transport: config.transport ?? fetchTransport,
    retryableStatuses: retryPolicy.retryableStatuses,
    maxRetryAfterMs: retryPolicy.maxRetryAfterMs,
    time,
  }
  const adapters = new Map<string, ProviderAdapter>()
  for (const kind of ['openai', 'anthropic', 'gemini'] as const) {
    adapters.set(kind, createAdapter(kind, adapterOptions))
  }

  let closed = false
  let nextCallId = 1

  const attemptTimeoutMsOf = (deployment: ResolvedDeployment, options: CallOptions): number => {
    const base =
      options.attemptTimeoutMs ??
      deployment.timeoutMs ??
      policies.attemptTimeoutMs ??
      DEFAULT_ATTEMPT_TIMEOUT_MS
    return base
  }

  interface AttemptOutcome {
    result: AdapterResult
    executionMs: number
  }

  const runAttempt = async (
    deployment: ResolvedDeployment,
    request: ChatRequest,
    options: CallOptions,
    deadlineEnd: number | null
  ): Promise<AttemptOutcome> => {
    const limiter = limiters.get(deployment.provider)
    if (!limiter) throw new ConfigError(`no limiter for provider "${deployment.provider}"`)
    const timeoutMs = attemptTimeoutMsOf(deployment, options)
    const remaining = deadlineEnd === null ? Number.POSITIVE_INFINITY : deadlineEnd - time.now()
    if (remaining <= 0) {
      throw new TimeoutError(
        'deadline',
        `call deadline exceeded before attempt on "${deployment.id}"`
      )
    }
    const attemptTimeoutMs = Math.min(timeoutMs, remaining)
    return limiter.run(
      async () => {
        const controller = new AbortController()
        let timedOut = false
        const onAbort = () => controller.abort()
        options.signal?.addEventListener('abort', onAbort, { once: true })
        const cancelTimer = time.setTimeout(() => {
          timedOut = true
          controller.abort()
        }, attemptTimeoutMs)
        const executionStart = time.now()
        try {
          const adapter = adapters.get(deployment.adapter)
          if (!adapter) throw new ConfigError(`no adapter for protocol "${deployment.adapter}"`)
          const result = await adapter.execute(request, deployment, controller.signal)
          return { result, executionMs: time.now() - executionStart }
        } catch (error) {
          if (error instanceof RequestAbortedError && timedOut) {
            throw new TimeoutError(
              'request',
              `attempt on "${deployment.id}" timed out after ${attemptTimeoutMs}ms`
            )
          }
          throw error
        } finally {
          cancelTimer()
          options.signal?.removeEventListener('abort', onAbort)
        }
      },
      { priority: options.priority ?? 0, signal: options.signal }
    )
  }

  const buildExclusions = (attemptsByDeployment: ReadonlyMap<string, number>) => {
    const exclude = new Map<string, string>()
    const now = time.now()
    for (const deployment of deployments) {
      const used = attemptsByDeployment.get(deployment.id) ?? 0
      if (used >= retryPolicy.maxAttemptsPerDeployment) {
        exclude.set(deployment.id, 'already attempted this call')
        continue
      }
      const breaker = breakers.get(deployment.id)
      if (breaker && !breaker.wouldAllow(now)) {
        const state = breaker.snapshot(now).state
        exclude.set(
          deployment.id,
          state === 'open' ? 'breaker open (cooldown)' : 'breaker half-open (probe slots busy)'
        )
      }
    }
    return exclude
  }

  const chat = async (request: ChatRequest, options: CallOptions = {}): Promise<ChatResult> => {
    if (closed) throw new ClientClosedError()
    const callId = options.callId ?? `call-${nextCallId++}`
    const startedAt = time.now()
    const deadlineMs = options.deadlineMs ?? retryPolicy.deadlineMs
    const deadlineEnd =
      deadlineMs !== null && deadlineMs !== undefined ? startedAt + deadlineMs : null
    const idempotency = options.idempotency ?? 'unknown'
    const failures: DeploymentFailure[] = []
    const attemptsByDeployment = new Map<string, number>()
    let attempt = 0
    let executedFailures = 0
    let lastError: LlmResilienceError | null = null
    let lastExecuted = false
    let lastDeployment: ResolvedDeployment | null = null
    let lastExplanation: RoutingExplanation | null = null
    let emitted = false

    const emitFinishedFailure = (error: unknown): void => {
      if (emitted) return
      emitted = true
      telemetry.onCallFinished?.({
        type: 'call-finished',
        callId,
        success: false,
        attempts: attempt,
        durationMs: time.now() - startedAt,
        error: summarizeError(error),
        routing: {
          mode: lastExplanation?.mode ?? 'unknown',
          selectedId: lastExplanation?.selectedId ?? null,
          reason: lastExplanation?.reason ?? '',
        },
        at: time.now(),
      })
    }

    try {
      validateChatRequest(request)

      // ---- Admission: the cheapest currently-available deployment must fit
      // the cost budget, otherwise the call is rejected before any attempt.
      if (costBudget) {
        const now = time.now()
        const available = deployments.filter((d) => breakers.get(d.id)?.wouldAllow(now) ?? true)
        if (available.length > 0) {
          const cheapest = Math.min(
            ...available.map((d) =>
              d.cost === null
                ? 0
                : estimateCostUnits(
                    d.cost,
                    options.estimatedInputTokens,
                    options.estimatedOutputTokens
                  )
            )
          )
          if (!costBudget.canAfford(cheapest)) {
            const snapshot = costBudget.snapshot(now)
            throw new BudgetExceededError(
              'cost',
              `estimated cost of ${cheapest} units exceeds the remaining cost budget ` +
                `(${snapshot.spentUnits}/${snapshot.limitUnits} units used in window)`,
              snapshot.limitUnits,
              snapshot.spentUnits
            )
          }
        }
      }

      const finalError = (
        reason: ExpirationReason,
        message: string,
        explanation?: RoutingExplanation
      ): AllDeploymentsFailedError =>
        new AllDeploymentsFailedError(
          reason,
          message,
          failures,
          attempt,
          explanation ?? lastExplanation ?? undefined
        )

      while (true) {
        if (attempt >= retryPolicy.maxAttempts) {
          throw finalError(
            'max-attempts',
            `giving up after ${attempt} attempt(s) (maxAttempts=${String(retryPolicy.maxAttempts)})`
          )
        }
        if (deadlineEnd !== null && time.now() >= deadlineEnd) {
          if (attempt === 0) {
            throw new TimeoutError(
              'deadline',
              `call deadline of ${String(deadlineMs)}ms exceeded before the first attempt`
            )
          }
          throw finalError('deadline', `call deadline of ${String(deadlineMs)}ms exceeded`)
        }

        const exclude = buildExclusions(attemptsByDeployment)
        const selection = router.select(exclude, options.routingMode)
        if (!selection) {
          const explanation = router.explain(exclude, options.routingMode)
          lastExplanation = explanation
          throw finalError(
            'no-eligible',
            attempt === 0
              ? `no eligible deployment: ${explanation.reason}`
              : `no eligible deployment remains: ${explanation.reason}`,
            explanation
          )
        }
        lastExplanation = selection.explanation
        const deployment = selection.deployment

        // ---- Retry gates (this block runs for every attempt after the first).
        if (attempt > 0 && lastError !== null && lastDeployment !== null) {
          let delayMs = 0
          let fromRetryAfter = false
          if (lastExecuted) {
            if (idempotency === 'unknown') {
              throw finalError(
                'idempotency',
                `not retrying after "${lastError.code}": the call is not declared ` +
                  `idempotency:"safe" or "replayable" (default "unknown" never retries)`
              )
            }
            if (retryBudget && !retryBudget.tryConsume()) {
              const snapshot = retryBudget.snapshot()
              throw finalError(
                'retry-budget',
                `retry budget exhausted (${snapshot.used}/${snapshot.maxRetries} retries in the current window)`
              )
            }
            const decision = computeRetryDelay(retryPolicy, lastError, executedFailures, rng)
            delayMs = decision.delayMs
            fromRetryAfter = decision.fromRetryAfter
          }
          if (deadlineEnd !== null && time.now() + delayMs >= deadlineEnd) {
            throw finalError('deadline', `call deadline of ${String(deadlineMs)}ms exceeded`)
          }
          const errorSummary: ErrorSummary = summarizeError(lastError)
          telemetry.onRetry?.({
            type: 'retry',
            callId,
            attempt,
            deploymentId: lastDeployment.id,
            provider: lastDeployment.provider,
            error: errorSummary,
            nextDelayMs: delayMs,
            nextDeploymentId: deployment.id,
            reason: lastExecuted
              ? fromRetryAfter
                ? `rate limited; honoring server Retry-After (${delayMs}ms, capped at ${String(retryPolicy.maxRetryAfterMs)}ms)`
                : `retryable failure "${lastError.code}"; backoff ${delayMs}ms (jitter: ${retryPolicy.jitter})`
              : `pre-execution failure "${lastError.code}"; failing over immediately (request never sent)`,
            at: time.now(),
          })
          if (deployment.id !== lastDeployment.id) {
            telemetry.onFallback?.({
              type: 'fallback',
              callId,
              fromDeploymentId: lastDeployment.id,
              fromProvider: lastDeployment.provider,
              toDeploymentId: deployment.id,
              toProvider: deployment.provider,
              attempt,
              at: time.now(),
            })
          }
          if (delayMs > 0) {
            await time.sleep(delayMs, options.signal)
          }
        }

        // ---- Breaker ticket (may open the half-open probing path).
        const breaker = breakers.get(deployment.id)
        if (!breaker) throw new ConfigError(`no breaker for deployment "${deployment.id}"`)
        const ticket = breaker.tryAcquire()
        if (!ticket.allowed) {
          // Another call changed breaker state between routing and now —
          // skip this deployment without consuming an attempt.
          continue
        }

        // ---- Execute the attempt.
        attempt++
        attemptsByDeployment.set(deployment.id, (attemptsByDeployment.get(deployment.id) ?? 0) + 1)
        const attemptStartedAt = time.now()
        try {
          const { result, executionMs } = await runAttempt(
            deployment,
            request,
            options,
            deadlineEnd
          )
          breaker.onSuccess()
          router.recordLatency(deployment.id, executionMs)
          let costUnits: number | undefined
          if (deployment.cost !== null) {
            costUnits = actualCostUnits(deployment.cost, result.usage)
            costBudget?.consume(costUnits)
          }
          const chatResult: ChatResult = {
            text: result.text,
            deploymentId: deployment.id,
            provider: deployment.provider,
            model: deployment.model,
            attempts: attempt,
            durationMs: time.now() - startedAt,
            usage: result.usage,
            costUnits,
            raw: result.raw,
          }
          emitted = true
          telemetry.onCallFinished?.({
            type: 'call-finished',
            callId,
            success: true,
            deploymentId: deployment.id,
            provider: deployment.provider,
            attempts: attempt,
            durationMs: chatResult.durationMs,
            usage: result.usage,
            costUnits,
            routing: {
              mode: lastExplanation?.mode ?? 'unknown',
              selectedId: lastExplanation?.selectedId ?? null,
              reason: lastExplanation?.reason ?? '',
            },
            at: time.now(),
          })
          return chatResult
        } catch (error) {
          const err: LlmResilienceError =
            error instanceof LlmResilienceError
              ? error
              : new NonRetryableError('unknown_error', String(error), { cause: error })

          if (err instanceof RequestAbortedError) {
            if (ticket.probe) breaker.releaseProbe()
            throw err
          }

          const isQueueFailure =
            err instanceof QueueOverflowError ||
            (err instanceof TimeoutError && err.scope === 'queue')
          if (isQueueFailure) {
            // The request never reached the provider: fail over without the
            // idempotency gate, retry budget, or backoff delay.
            if (ticket.probe) breaker.releaseProbe()
            lastError = err
            lastExecuted = false
            lastDeployment = deployment
            failures.push({
              deploymentId: deployment.id,
              provider: deployment.provider,
              attempts: attemptsByDeployment.get(deployment.id) ?? 1,
              startedAt: attemptStartedAt,
              durationMs: time.now() - attemptStartedAt,
              code: err.code,
              message: truncate(err.message, 200),
              retryable: err.retryable,
              preExecution: true,
            })
            continue
          }

          if (err instanceof TimeoutError && err.scope === 'deadline') {
            throw finalError('deadline', `call deadline of ${String(deadlineMs)}ms exceeded`)
          }

          executedFailures++
          if (err.retryable) {
            breaker.onFailure()
          } else if (ticket.probe) {
            // A client error (4xx) says nothing about provider health.
            breaker.releaseProbe()
          }
          lastError = err
          lastExecuted = true
          lastDeployment = deployment
          failures.push({
            deploymentId: deployment.id,
            provider: deployment.provider,
            attempts: attemptsByDeployment.get(deployment.id) ?? 1,
            startedAt: attemptStartedAt,
            durationMs: time.now() - attemptStartedAt,
            code: err.code,
            message: truncate(err.message, 200),
            status: statusOf(err),
            retryable: err.retryable,
            retryAfterMs: retryAfterOf(err),
            preExecution: false,
          })
          if (!err.retryable) {
            // Non-retryable errors abort the call: the same request would
            // fail identically on every other deployment.
            throw err
          }
          // retryable → loop continues (gates at the top of the next iteration)
        }
      }
    } catch (error) {
      emitFinishedFailure(error)
      throw error
    }
  }

  return {
    chat,
    explainRouting: (options?: { routingMode?: RoutingMode }) =>
      router.explain(buildExclusions(new Map()), options?.routingMode),
    breakerSnapshot: () => {
      const snapshot: Record<string, BreakerSnapshot> = {}
      for (const [id, breaker] of breakers) snapshot[id] = breaker.snapshot()
      return snapshot
    },
    queueSnapshot: () => {
      const snapshot: Record<string, QueueSnapshot> = {}
      for (const [provider, limiter] of limiters) snapshot[provider] = limiter.snapshot()
      return snapshot
    },
    budgetSnapshot: (): BudgetSnapshot => ({
      cost:
        costBudget === null
          ? null
          : (() => {
              const s = costBudget.snapshot()
              return {
                windowStart: s.windowStart,
                windowMs: s.windowMs,
                limitUnits: s.limitUnits,
                spentUnits: s.spentUnits,
              }
            })(),
      retry:
        retryBudget === null
          ? null
          : (() => {
              const s = retryBudget.snapshot()
              return {
                windowStart: s.windowStart,
                windowMs: s.windowMs,
                maxRetries: s.maxRetries,
                used: s.used,
              }
            })(),
    }),
    close: () => {
      closed = true
      for (const limiter of limiters.values()) limiter.close()
    },
  }
}
