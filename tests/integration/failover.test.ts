import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AllDeploymentsFailedError,
  createReliableClient,
  ProviderHttpError,
  RequestAbortedError,
} from '../../src/index.js'
import type { RetryEvent, TelemetryEvent, Transport, TransportRequest } from '../../src/index.js'
import { deployment, openAiText, providerError, toResponse } from '../fixtures/transports.js'

/**
 * End-to-end call flows with scripted transports. Fake timers drive backoff
 * sleeps deterministically; the default production time source (Date.now +
 * native timers) is what gets patched, so no test-only code paths exist.
 */

const userRequest = { messages: [{ role: 'user' as const, content: 'hello' }] }

/** Transport that 500s on the primary and succeeds on the backup. */
const failingPrimaryTransport: Transport = async (request: TransportRequest) =>
  toResponse(
    request.url.includes('backup.example.com')
      ? openAiText('backup says hi')
      : providerError(500, 'upstream exploded')
  )

describe('failover integration', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('serves the happy path in a single attempt with full telemetry', async () => {
    const events: TelemetryEvent[] = []
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary],
      policies: {
        telemetry: {
          onCallFinished: (event) => {
            if (event.type === 'call-finished') events.push(event)
          },
        },
      },
      transport: async () => toResponse(openAiText('hello there', { input: 5, output: 9 })),
    })
    const result = await client.chat(userRequest)
    expect(result).toMatchObject({
      text: 'hello there',
      deploymentId: 'openai-primary',
      attempts: 1,
      usage: { inputTokens: 5, outputTokens: 9 },
    })
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    expect(result.raw).toHaveProperty('choices')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'call-finished',
      callId: 'call-1',
      success: true,
      attempts: 1,
      deploymentId: 'openai-primary',
      usage: { inputTokens: 5, outputTokens: 9 },
      routing: { mode: 'weighted', selectedId: 'openai-primary' },
    })
  })

  it('fails over to the backup deployment and emits retry + fallback events', async () => {
    const events: TelemetryEvent[] = []
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary, deployment.openaiBackup],
      policies: {
        routing: { mode: 'round-robin' },
        retry: { initialDelayMs: 0, jitter: 'none' },
        telemetry: {
          onRetry: (event) => {
            if (event.type === 'retry') events.push(event)
          },
          onFallback: (event) => {
            if (event.type === 'fallback') events.push(event)
          },
          onCallFinished: (event) => {
            if (event.type === 'call-finished') events.push(event)
          },
        },
      },
      transport: failingPrimaryTransport,
    })
    const result = await client.chat(userRequest, { idempotency: 'safe' })
    expect(result.text).toBe('backup says hi')
    expect(result.attempts).toBe(2)
    expect(result.deploymentId).toBe('openai-backup')

    const retry = events.find((event) => event.type === 'retry')
    expect(retry).toMatchObject({
      attempt: 1,
      deploymentId: 'openai-primary',
      nextDeploymentId: 'openai-backup',
      nextDelayMs: 0,
      error: { code: 'provider_http_retryable', status: 500, retryable: true },
    })
    const fallback = events.find((event) => event.type === 'fallback')
    expect(fallback).toMatchObject({
      fromDeploymentId: 'openai-primary',
      toDeploymentId: 'openai-backup',
      attempt: 1,
    })
    const finished = events.find((event) => event.type === 'call-finished')
    expect(finished).toMatchObject({ success: true, attempts: 2, deploymentId: 'openai-backup' })
  })

  it('reports per-deployment failure metadata when every attempt fails', async () => {
    const bothFail: Transport = async () => toResponse(providerError(503, 'down for maintenance'))
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary, deployment.openaiBackup],
      policies: { routing: { mode: 'round-robin' }, retry: { initialDelayMs: 0, jitter: 'none' } },
      transport: bothFail,
    })
    const failure = await client.chat(userRequest, { idempotency: 'replayable' }).catch((e) => e)
    expect(failure).toBeInstanceOf(AllDeploymentsFailedError)
    expect(failure.reason).toBe('no-eligible')
    expect(failure.attempts).toBe(2)
    expect(failure.failures.map((f: { deploymentId: string }) => f.deploymentId).sort()).toEqual([
      'openai-backup',
      'openai-primary',
    ])
    for (const record of failure.failures) {
      expect(record.code).toBe('provider_http_retryable')
      expect(record.status).toBe(503)
      expect(record.retryable).toBe(true)
      expect(record.preExecution).toBe(false)
      expect(record.durationMs).toBeGreaterThanOrEqual(0)
    }
  })

  it('caps total attempts at maxAttempts across the failover chain', async () => {
    const allFail: Transport = async () => toResponse(providerError(500, 'nope'))
    const client = createReliableClient({
      deployments: [
        { ...deployment.openaiPrimary },
        { ...deployment.openaiBackup },
        { ...deployment.anthropic },
      ],
      policies: {
        routing: { mode: 'round-robin' },
        retry: { maxAttempts: 3, initialDelayMs: 0, jitter: 'none' },
      },
      transport: allFail,
    })
    const failure = await client.chat(userRequest, { idempotency: 'safe' }).catch((e) => e)
    expect(failure).toBeInstanceOf(AllDeploymentsFailedError)
    expect(failure.reason).toBe('max-attempts')
    expect(failure.attempts).toBe(3)
    expect(failure.failures).toHaveLength(3)
  })

  it('requires an explicit idempotency policy before retrying a sent request', async () => {
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary, deployment.openaiBackup],
      policies: { routing: { mode: 'round-robin' }, retry: { initialDelayMs: 0 } },
      transport: failingPrimaryTransport,
    })
    const failure = await client.chat(userRequest).catch((e) => e)
    expect(failure).toBeInstanceOf(AllDeploymentsFailedError)
    expect(failure.reason).toBe('idempotency')
    expect(failure.attempts).toBe(1)
    expect(failure.message).toContain('idempotency')
    // Declaring the same call replayable unlocks the failover.
    const ok = await client.chat(userRequest, { idempotency: 'replayable' })
    expect(ok.text).toBe('backup says hi')
  })

  it('retries the same deployment when maxAttemptsPerDeployment is raised', async () => {
    const events: TelemetryEvent[] = []
    let call = 0
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary],
      policies: {
        retry: { maxAttempts: 3, maxAttemptsPerDeployment: 3, initialDelayMs: 0, jitter: 'none' },
        telemetry: {
          onRetry: (event) => {
            if (event.type === 'retry') events.push(event)
          },
          onFallback: (event) => {
            if (event.type === 'fallback') events.push(event)
          },
        },
      },
      transport: async () => {
        call++
        return toResponse(call < 3 ? providerError(500, 'flaky') : openAiText('finally'))
      },
    })
    const result = await client.chat(userRequest, { idempotency: 'safe' })
    expect(result).toMatchObject({ text: 'finally', attempts: 3, deploymentId: 'openai-primary' })
    // Same-deployment retries emit onRetry but never onFallback.
    expect(events.filter((event) => event.type === 'retry')).toHaveLength(2)
    expect(events.filter((event) => event.type === 'fallback')).toHaveLength(0)
  })

  it('aborts the whole call on non-retryable provider errors', async () => {
    const events: TelemetryEvent[] = []
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary, deployment.openaiBackup],
      policies: {
        telemetry: {
          onCallFinished: (event) => {
            if (event.type === 'call-finished') events.push(event)
          },
        },
      },
      transport: async () => toResponse(providerError(400, 'invalid request body')),
    })
    const failure = await client.chat(userRequest).catch((e) => e)
    expect(failure).toBeInstanceOf(ProviderHttpError)
    expect(failure.status).toBe(400)
    expect(failure.retryable).toBe(false)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      success: false,
      attempts: 1,
      error: { code: 'provider_http_non_retryable', status: 400 },
    })
    // The 400 did not poison the breaker (client error, not provider health).
    expect(client.breakerSnapshot()['openai-primary']?.state).toBe('closed')
  })

  it('fails over when a provider queue is saturated (provider isolation)', async () => {
    const gate = { resolve: (_?: void) => {} }
    const firstCallGate = new Promise<void>((resolve) => {
      gate.resolve = resolve
    })
    const transport: Transport = async (request) => {
      if (request.url.includes('backup.example.com')) {
        return toResponse(openAiText('backup handled it'))
      }
      await firstCallGate // occupies the openai provider slot indefinitely
      return toResponse(openAiText('primary after long wait'))
    }
    const client = createReliableClient({
      deployments: [
        { ...deployment.openaiPrimary, provider: 'openai' },
        { ...deployment.openaiBackup, provider: 'openai-backup' },
      ],
      policies: {
        routing: { mode: 'fixed', pinDeploymentId: 'openai-primary' },
        queue: { concurrency: 1, capacity: 0, queueTimeoutMs: 1_000 },
        retry: { initialDelayMs: 0 },
      },
      transport,
    })
    const firstCall = client.chat(userRequest, { idempotency: 'safe' })
    await vi.advanceTimersByTimeAsync(0)
    const secondCall = await client.chat(userRequest)
    expect(secondCall).toMatchObject({ text: 'backup handled it', attempts: 2 })
    const failure = secondCall as unknown as { attempts: number }
    expect(failure.attempts).toBe(2)
    // The first call is unaffected and completes when the gate opens.
    gate.resolve()
    const first = await firstCall
    expect(first.text).toBe('primary after long wait')
    const queueSnapshot = client.queueSnapshot()
    expect(queueSnapshot['openai']?.totalRejected).toBe(1)
  })

  it('opens a breaker after repeated failures and cools the deployment down', async () => {
    const events: TelemetryEvent[] = []
    const client = createReliableClient({
      deployments: [
        { ...deployment.openaiPrimary, provider: 'openai' },
        { ...deployment.openaiBackup, provider: 'openai-backup' },
      ],
      policies: {
        routing: { mode: 'round-robin' },
        retry: { initialDelayMs: 0, jitter: 'none' },
        breaker: { minimumThroughput: 2, failureRateThreshold: 0.5, recoveryTimeoutMs: 30_000 },
        telemetry: {
          onCooldown: (event) => {
            if (event.type === 'cooldown') events.push(event)
          },
        },
      },
      transport: failingPrimaryTransport,
    })
    // Call 1: primary fails, backup succeeds. Call 2: round-robin hits backup.
    const first = await client.chat(userRequest, { idempotency: 'safe' })
    expect(first.deploymentId).toBe('openai-backup')
    const second = await client.chat(userRequest, { idempotency: 'safe' })
    expect(second.deploymentId).toBe('openai-backup')
    // Call 3: round-robin returns to primary — second failure opens breaker.
    const third = await client.chat(userRequest, { idempotency: 'safe' })
    expect(third.deploymentId).toBe('openai-backup')
    expect(client.breakerSnapshot()['openai-primary']?.state).toBe('open')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'cooldown',
      deploymentId: 'openai-primary',
      provider: 'openai',
      durationMs: 30_000,
      reason: 'breaker-opened',
      failureRate: 1,
      windowRequests: 2,
    })
    // Call 4: primary is in cooldown; router explains the exclusion.
    const fourth = await client.chat(userRequest, { idempotency: 'safe' })
    expect(fourth.attempts).toBe(1)
    expect(fourth.deploymentId).toBe('openai-backup')
    const explanation = client.explainRouting()
    const primary = explanation.candidates.find((c) => c.id === 'openai-primary')
    expect(primary).toMatchObject({ eligible: false, breakerState: 'open' })
    expect(primary?.excludedReason).toContain('breaker open')
  })

  it('propagates user aborts immediately without wrapping them', async () => {
    const events: TelemetryEvent[] = []
    const gate = new Promise<never>(() => {})
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary],
      policies: {
        telemetry: {
          onCallFinished: (event) => {
            if (event.type === 'call-finished') events.push(event)
          },
        },
      },
      transport: async () => gate,
    })
    const controller = new AbortController()
    const call = client.chat(userRequest, { signal: controller.signal })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    const failure = await call.catch((e) => e)
    expect(failure).toBeInstanceOf(RequestAbortedError)
    expect(failure.code).toBe('aborted')
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ success: false, error: { code: 'aborted' } })
  })

  it('aborts queued calls via AbortSignal before they reach a provider', async () => {
    const gate = { resolve: (_?: void) => {} }
    const release = new Promise<void>((resolve) => {
      gate.resolve = resolve
    })
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary],
      policies: { queue: { concurrency: 1, capacity: 5, queueTimeoutMs: 10_000 } },
      transport: async () => {
        await release
        return toResponse(openAiText('done'))
      },
    })
    const first = client.chat(userRequest)
    await vi.advanceTimersByTimeAsync(0)
    const controller = new AbortController()
    const queued = client.chat(userRequest, { signal: controller.signal })
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    const failure = await queued.catch((e) => e)
    expect(failure).toBeInstanceOf(RequestAbortedError)
    expect(failure.message).toContain('queued')
    expect(client.queueSnapshot().openai?.totalAborts).toBe(1)
    gate.resolve()
    expect((await first).text).toBe('done')
  })

  it('classifies 429 with Retry-After as a rate limit and honors the hint', async () => {
    const retries: RetryEvent[] = []
    let responses = 0
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary],
      policies: {
        retry: { maxAttempts: 2, maxAttemptsPerDeployment: 2, initialDelayMs: 500, jitter: 'none' },
        telemetry: {
          onRetry: (event) => {
            if (event.type === 'retry') retries.push(event)
          },
        },
      },
      transport: async () => {
        responses++
        return toResponse(
          responses === 1
            ? providerError(429, 'slow down', { 'retry-after': '2' })
            : openAiText('after rate limit')
        )
      },
    })
    // Fake timers own the clock: advance through the Retry-After sleep while
    // the call is in flight, then collect the retried result.
    const call = client.chat(userRequest, { idempotency: 'safe' })
    await vi.advanceTimersByTimeAsync(2_000)
    const result = await call
    expect(result).toMatchObject({ text: 'after rate limit', attempts: 2 })
    // Server asked for 2 seconds: the engine slept exactly 2000ms (not 500).
    const retry = retries[0]
    expect(retry).toMatchObject({
      type: 'retry',
      nextDelayMs: 2_000,
      error: { code: 'rate_limited', status: 429, retryAfterMs: 2_000 },
    })
    expect(retry?.reason).toContain('Retry-After')
  })

  it('maps network failures to retryable errors and fails over', async () => {
    const client = createReliableClient({
      deployments: [
        { ...deployment.openaiPrimary, provider: 'openai' },
        { ...deployment.openaiBackup, provider: 'openai-backup' },
      ],
      policies: { routing: { mode: 'round-robin' }, retry: { initialDelayMs: 0 } },
      transport: async (request) => {
        if (request.url.includes('backup.example.com')) {
          return toResponse(openAiText('network is fine here'))
        }
        throw new TypeError('fetch failed: ECONNRESET')
      },
    })
    const result = await client.chat(userRequest, { idempotency: 'safe' })
    expect(result).toMatchObject({ text: 'network is fine here', attempts: 2 })
    // The network failure counted as a breaker failure for the primary.
    expect(client.breakerSnapshot()['openai-primary']?.failures).toBe(1)
  })

  it('surfaces HTTP 529 (provider overloaded) as retryable', async () => {
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary],
      policies: { retry: { maxAttempts: 2, maxAttemptsPerDeployment: 2, initialDelayMs: 0 } },
      transport: async () => toResponse(providerError(529, 'overloaded')),
    })
    const failure = await client.chat(userRequest, { idempotency: 'safe' }).catch((e) => e)
    expect(failure).toBeInstanceOf(AllDeploymentsFailedError)
    expect(failure.failures[0]).toMatchObject({ code: 'provider_http_retryable', status: 529 })
    expect(failure.failures[0]!.retryable).toBe(true)
  })

  it('retries timeout-classified attempts and succeeds on the second try', async () => {
    let calls = 0
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary],
      policies: {
        attemptTimeoutMs: 500,
        retry: { maxAttempts: 2, maxAttemptsPerDeployment: 2, initialDelayMs: 0, jitter: 'none' },
      },
      transport: async () => {
        calls++
        if (calls === 1) {
          return new Promise(() => {}) // hangs until the attempt timeout aborts it
        }
        return toResponse(openAiText('fast this time'))
      },
    })
    const call = client.chat(userRequest, { idempotency: 'safe' })
    await vi.advanceTimersByTimeAsync(600)
    const result = await call
    expect(result).toMatchObject({ text: 'fast this time', attempts: 2 })
    expect(client.breakerSnapshot()['openai-primary']?.failures).toBe(1)
  })
})
