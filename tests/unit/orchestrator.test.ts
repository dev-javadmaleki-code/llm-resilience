import { describe, expect, it, vi } from 'vitest'
import { createReliableClient, validateClientConfig } from '../../src/index.js'
import type { ReliableClientConfig } from '../../src/index.js'
import { deployment, openAiText, toResponse } from '../fixtures/transports.js'

const validConfig = (): ReliableClientConfig => ({
  deployments: [{ ...deployment.openaiPrimary }],
})

const expectInvalid = (mutate: (config: ReliableClientConfig) => void, fragment: RegExp) => {
  const config = validConfig()
  mutate(config)
  expect(() => validateClientConfig(config)).toThrow(fragment)
}

describe('client configuration validation', () => {
  it('accepts the minimal valid configuration', () => {
    expect(() => validateClientConfig(validConfig())).not.toThrow()
  })

  it('requires at least one deployment', () => {
    expectInvalid((c) => void (c.deployments = []), /at least one deployment/)
  })

  it('requires unique deployment ids', () => {
    expectInvalid(
      (c) => void c.deployments.push({ ...deployment.openaiBackup, id: 'openai-primary' }),
      /duplicate deployment id/
    )
  })

  it('requires a known adapter kind', () => {
    expectInvalid(
      (c) => void ((c.deployments[0] as { adapter: string }).adapter = 'groq'),
      /adapter must be/
    )
  })

  it('requires a non-empty provider label', () => {
    expectInvalid((c) => void (c.deployments[0]!.provider = ''), /provider must be/)
  })

  it('requires http(s) base URLs', () => {
    expectInvalid((c) => void (c.deployments[0]!.baseUrl = 'ftp://x'), /baseUrl must be an http/)
  })

  it('requires non-empty model and string apiKey', () => {
    expectInvalid((c) => void (c.deployments[0]!.model = ''), /model must be/)
    expectInvalid((c) => void (c.deployments[0]!.apiKey = 5 as unknown as string), /apiKey/)
  })

  it('validates weight and timeoutMs ranges', () => {
    expectInvalid((c) => void (c.deployments[0]!.weight = -1), /weight/)
    expectInvalid((c) => void (c.deployments[0]!.timeoutMs = 0), /timeoutMs/)
  })

  it('validates cost tables', () => {
    expectInvalid(
      (c) =>
        void (c.deployments[0]!.cost = { inputPerMillionTokens: -1, outputPerMillionTokens: 1 }),
      /cost table/
    )
    expectInvalid(
      (c) =>
        void (c.deployments[0]!.cost = {
          inputPerMillionTokens: 1,
          outputPerMillionTokens: 1,
          typicalInputTokens: -5,
        }),
      /typicalInputTokens/
    )
  })

  it('validates routing policy fields', () => {
    expectInvalid((c) => void (c.policies = { routing: { mode: 'random' as never } }), /mode/)
    expectInvalid((c) => void (c.policies = { routing: { latencyAlpha: 0 } }), /latencyAlpha/)
    expectInvalid((c) => void (c.policies = { routing: { latencyAlpha: 1.5 } }), /latencyAlpha/)
    expectInvalid(
      (c) => void (c.policies = { routing: { initialLatencyMs: -1 } }),
      /initialLatencyMs/
    )
    expectInvalid(
      (c) => void (c.policies = { routing: { pinDeploymentId: 'missing' } }),
      /pinDeploymentId/
    )
  })

  it('validates retry policy fields', () => {
    expectInvalid((c) => void (c.policies = { retry: { maxAttempts: 0 } }), /maxAttempts/)
    expectInvalid(
      (c) => void (c.policies = { retry: { maxAttemptsPerDeployment: 0 } }),
      /maxAttemptsPerDeployment/
    )
    expectInvalid((c) => void (c.policies = { retry: { initialDelayMs: -1 } }), /initialDelayMs/)
    expectInvalid((c) => void (c.policies = { retry: { maxDelayMs: -1 } }), /maxDelayMs/)
    expectInvalid(
      (c) => void (c.policies = { retry: { initialDelayMs: 500, maxDelayMs: 100 } }),
      /maxDelayMs must be >= initialDelayMs/
    )
    expectInvalid(
      (c) => void (c.policies = { retry: { backoffMultiplier: 0.5 } }),
      /backoffMultiplier/
    )
    expectInvalid((c) => void (c.policies = { retry: { jitter: 'lots' as never } }), /jitter/)
    expectInvalid(
      (c) => void (c.policies = { retry: { retryableStatuses: [200] } }),
      /retryableStatuses/
    )
    expectInvalid(
      (c) => void (c.policies = { retry: { retryableStatuses: 'nope' as never } }),
      /retryableStatuses/
    )
    expectInvalid((c) => void (c.policies = { retry: { maxRetryAfterMs: -1 } }), /maxRetryAfterMs/)
    expectInvalid((c) => void (c.policies = { retry: { deadlineMs: 0 } }), /deadlineMs/)
  })

  it('validates breaker policy fields', () => {
    expectInvalid(
      (c) => void (c.policies = { breaker: { failureRateThreshold: 1.5 } }),
      /failureRateThreshold/
    )
    expectInvalid(
      (c) => void (c.policies = { breaker: { minimumThroughput: 0 } }),
      /minimumThroughput/
    )
    expectInvalid((c) => void (c.policies = { breaker: { rollingWindowMs: 0 } }), /rollingWindowMs/)
    expectInvalid(
      (c) => void (c.policies = { breaker: { recoveryTimeoutMs: -1 } }),
      /recoveryTimeoutMs/
    )
    expectInvalid(
      (c) => void (c.policies = { breaker: { halfOpenMaxConcurrentProbes: 0 } }),
      /halfOpenMaxConcurrentProbes/
    )
  })

  it('validates queue policy fields, including per-provider overrides', () => {
    expectInvalid((c) => void (c.policies = { queue: { concurrency: 0 } }), /concurrency/)
    expectInvalid((c) => void (c.policies = { queue: { capacity: -1 } }), /capacity/)
    expectInvalid((c) => void (c.policies = { queue: { queueTimeoutMs: 0 } }), /queueTimeoutMs/)
    expectInvalid((c) => void (c.policies = { queue: { agingStepMs: 0 } }), /agingStepMs/)
    expectInvalid(
      (c) => void (c.policies = { queue: { providers: { openai: { concurrency: 0 } } } }),
      /providers\["openai"\]/
    )
  })

  it('validates budget policy fields', () => {
    expectInvalid((c) => void (c.policies = { budget: { cost: { limitUnits: -1 } } }), /limitUnits/)
    expectInvalid(
      (c) => void (c.policies = { budget: { cost: { limitUnits: 1, windowMs: 0 } } }),
      /cost.*windowMs/
    )
    expectInvalid(
      (c) => void (c.policies = { budget: { retry: { maxRetries: -1 } } }),
      /maxRetries/
    )
    expectInvalid(
      (c) => void (c.policies = { budget: { retry: { maxRetries: 1, windowMs: 0 } } }),
      /retry.*windowMs/
    )
  })

  it('validates the attempt timeout', () => {
    expectInvalid((c) => void (c.policies = { attemptTimeoutMs: 0 }), /attemptTimeoutMs/)
  })
})

describe('chat request validation', () => {
  const client = () =>
    createReliableClient({
      ...validConfig(),
      transport: async () => {
        throw new Error('unreachable')
      },
    })

  it('rejects empty and malformed message lists', async () => {
    const c = client()
    await expect(c.chat({ messages: [] })).rejects.toThrow(/messages/)
    await expect(c.chat({ messages: [{ role: 'robot' as never, content: 'x' }] })).rejects.toThrow(
      /role/
    )
    await expect(c.chat({ messages: [{ role: 'user', content: 5 as never }] })).rejects.toThrow(
      /content/
    )
  })

  it('rejects out-of-range maxTokens and temperature', async () => {
    const c = client()
    await expect(
      c.chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 0 })
    ).rejects.toThrow(/maxTokens/)
    await expect(
      c.chat({ messages: [{ role: 'user', content: 'x' }], temperature: 3 })
    ).rejects.toThrow(/temperature/)
  })
})

describe('client surface', () => {
  it('exposes routing explanations with candidate scores', () => {
    const client = createReliableClient({
      deployments: [
        { ...deployment.openaiPrimary, weight: 2 },
        { ...deployment.gemini, weight: 1 },
      ],
      transport: async () => {
        throw new Error('unused')
      },
    })
    const explanation = client.explainRouting({ routingMode: 'latency' })
    expect(explanation.mode).toBe('latency')
    expect(explanation.candidates.map((c) => c.id)).toEqual(['openai-primary', 'gemini-a'])
    expect(explanation.reason).toContain('latency')
    // Default mode is weighted in the no-arg variant.
    expect(client.explainRouting().mode).toBe('weighted')
  })

  it('exposes breaker, queue and budget snapshots', async () => {
    const transport = vi.fn(async () => toResponse(openAiText('ok')))
    const client = createReliableClient({
      deployments: [deployment.openaiPrimary, deployment.gemini],
      policies: {
        // Pin the call to the openai-shaped mock — default weighted routing
        // would randomly pick the gemini deployment (RNG defaults to
        // Math.random), whose adapter cannot parse an openai-shaped body.
        routing: { mode: 'fixed', pinDeploymentId: 'openai-primary' },
        budget: { cost: { limitUnits: 1_000, windowMs: 60_000 } },
        queue: { providers: { openai: { concurrency: 2 } } },
      },
      transport,
    })
    expect(Object.keys(client.breakerSnapshot()).sort()).toEqual(['gemini-a', 'openai-primary'])
    expect(client.breakerSnapshot()['openai-primary']).toMatchObject({ state: 'closed' })
    expect(Object.keys(client.queueSnapshot()).sort()).toEqual(['gemini', 'openai'])
    expect(client.queueSnapshot().openai).toMatchObject({ running: 0, capacity: 100 })
    expect(client.budgetSnapshot().cost).toMatchObject({ limitUnits: 1_000, spentUnits: 0 })

    const result = await client.chat({ messages: [{ role: 'user', content: 'hi' }] })
    expect(result.text).toBe('ok')
    expect(client.breakerSnapshot()['openai-primary']).toMatchObject({ successes: 1 })
    expect(transport).toHaveBeenCalledTimes(1)
    client.close()
    client.close() // idempotent
  })

  it('rejects calls after close()', async () => {
    const client = createReliableClient({
      ...validConfig(),
      transport: async () => toResponse(openAiText('ok')),
    })
    client.close()
    await expect(
      client.chat({ messages: [{ role: 'user', content: 'hi' }] })
    ).rejects.toMatchObject({
      code: 'client_closed',
    })
  })
})
