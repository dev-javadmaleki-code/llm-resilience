/**
 * Contract tests: the public API surface of the package. These tests fail
 * whenever an exported symbol is removed, renamed or changes its documented
 * behavior — the guarantees downstream users build against.
 */
import { describe, expect, it } from 'vitest'
import * as resilience from '../../src/index.js'
import {
  AllDeploymentsFailedError,
  CircuitBreaker,
  createReliableClient,
  validateClientConfig,
  applyJitter,
  computeBackoffDelay,
  isRetryableStatus,
  parseRetryAfter,
  type ReliableClientConfig,
} from '../../src/index.js'

const MINIMAL_CONFIG: ReliableClientConfig = {
  deployments: [
    {
      id: 'primary',
      provider: 'openai',
      adapter: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'example-standard',
      apiKey: '',
    },
  ],
}

describe('public API surface', () => {
  it('exports the documented functions and classes', () => {
    expect(typeof createReliableClient).toBe('function')
    expect(typeof validateClientConfig).toBe('function')
    expect(typeof CircuitBreaker).toBe('function')
    expect(typeof applyJitter).toBe('function')
    expect(typeof computeBackoffDelay).toBe('function')
    expect(typeof isRetryableStatus).toBe('function')
    expect(typeof parseRetryAfter).toBe('function')
    expect(typeof resilience.withRetry).toBe('function')
    expect(typeof resilience.withTimeout).toBe('function')
    expect(typeof resilience.createOpenAIAdapter).toBe('function')
    expect(typeof resilience.createAnthropicAdapter).toBe('function')
    expect(typeof resilience.createGeminiAdapter).toBe('function')
    expect(typeof resilience.fetchTransport).toBe('function')
  })

  it('validateClientConfig accepts a minimal valid config and rejects a broken one', () => {
    expect(() => validateClientConfig(MINIMAL_CONFIG)).not.toThrow()
    expect(() => validateClientConfig({ ...MINIMAL_CONFIG, deployments: [] })).toThrow()
    const base = MINIMAL_CONFIG.deployments[0]
    expect(base).toBeDefined()
    if (base !== undefined) {
      expect(() =>
        validateClientConfig({ ...MINIMAL_CONFIG, deployments: [{ ...base, id: '' }] })
      ).toThrow()
      expect(() =>
        validateClientConfig({
          ...MINIMAL_CONFIG,
          deployments: [{ ...base, baseUrl: 'ftp://nope' }],
        })
      ).toThrow()
    }
  })

  it('createReliableClient returns the documented chat surface', () => {
    const client = createReliableClient(MINIMAL_CONFIG)
    expect(typeof client.chat).toBe('function')
    expect(typeof client.close).toBe('function')
    expect(() => client.close()).not.toThrow()
  })

  it('retry helpers honor their documented contracts', () => {
    const policy = { initialDelayMs: 100, maxDelayMs: 1_000, backoffMultiplier: 2 }
    expect(computeBackoffDelay(policy, 1)).toBe(100)
    expect(computeBackoffDelay(policy, 2)).toBe(200)
    expect(computeBackoffDelay(policy, 10)).toBe(1_000) // capped
    expect(applyJitter(500, 'none')).toBe(500)
    expect(applyJitter(500, 'full')).toBeLessThanOrEqual(500)
    expect(applyJitter(500, 'full')).toBeGreaterThanOrEqual(0)
  })

  it('HTTP classification separates retryable from terminal statuses', () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      expect(isRetryableStatus(status)).toBe(true)
    }
    for (const status of [400, 401, 403, 404, 422]) {
      expect(isRetryableStatus(status)).toBe(false)
    }
  })

  it('parseRetryAfter accepts seconds and HTTP dates, ignores garbage', () => {
    const now = Date.parse('Wed, 21 Oct 2015 07:28:00 GMT')
    expect(parseRetryAfter('7', now)).toBe(7_000)
    expect(parseRetryAfter('Wed, 21 Oct 2015 07:29:00 GMT', now)).toBe(60_000)
    expect(parseRetryAfter('not a date', now)).toBeNull()
  })

  it('error classes expose structured metadata', () => {
    const error = new AllDeploymentsFailedError('no-eligible', 'all deployments failed', [], 0)
    expect(error).toBeInstanceOf(resilience.LlmResilienceError)
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBeTruthy()
    expect(error.message).toBe('all deployments failed')
    expect(Array.isArray(error.failures)).toBe(true)
  })
})
