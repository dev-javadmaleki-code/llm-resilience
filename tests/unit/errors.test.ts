import { describe, expect, it } from 'vitest'
import {
  AllDeploymentsFailedError,
  BudgetExceededError,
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
} from '../../src/index.js'

describe('error taxonomy', () => {
  it('derives every error from LlmResilienceError with a stable code', () => {
    const cases: Array<[LlmResilienceError, string]> = [
      [new NetworkError('net down'), 'network_error'],
      [new RateLimitError('slow down', 500), 'rate_limited'],
      [new TimeoutError('request', 'too slow'), 'timeout'],
      [new RetryableHttpError('boom', 503), 'provider_http_retryable'],
      [new NonRetryableError('bad', 'bad'), 'bad'],
      [new ProviderHttpError('bad request', 400), 'provider_http_non_retryable'],
      [new ProviderProtocolError('bad shape'), 'provider_protocol'],
      [new QueueOverflowError('full', 'openai'), 'queue_overflow'],
      [new BudgetExceededError('cost', 'no money', 100, 90), 'budget_exceeded'],
      [new RequestAbortedError('cancelled'), 'aborted'],
      [new ConfigError('invalid'), 'invalid_config'],
    ]
    for (const [error, code] of cases) {
      expect(error instanceof LlmResilienceError).toBe(true)
      expect(error.code).toBe(code)
      expect(error.message).toBeTruthy()
    }
  })

  it('marks retryability per class', () => {
    expect(new NetworkError('x').retryable).toBe(true)
    expect(new RateLimitError('x').retryAfterMs).toBeUndefined()
    expect(new RateLimitError('x', 250).retryAfterMs).toBe(250)
    expect(new RateLimitError('x').status).toBe(429)
    expect(new RetryableError('code', 'x').retryable).toBe(true)
    expect(new RetryableHttpError('x', 529).retryable).toBe(true)
    expect(new RetryableHttpError('x', 500).status).toBe(500)
    expect(new TimeoutError('queue', 'x').retryable).toBe(true)
    expect(new TimeoutError('request', 'x').scope).toBe('request')
    expect(new TimeoutError('deadline', 'x').scope).toBe('deadline')
    expect(new NonRetryableError('c', 'x').retryable).toBe(false)
    expect(new ProviderHttpError('x', 401).retryable).toBe(false)
    expect(new ProviderHttpError('x', 403).status).toBe(403)
    expect(new QueueOverflowError('x', 'p').retryable).toBe(false)
    expect(new QueueOverflowError('x', 'p').provider).toBe('p')
    expect(new BudgetExceededError('cost', 'x', 10, 5).budget).toBe('cost')
    expect(new BudgetExceededError('retry', 'x', 10, 5).limit).toBe(10)
    expect(new BudgetExceededError('retry', 'x', 10, 5).used).toBe(5)
  })

  it('preserves the cause option', () => {
    const cause = new Error('root cause')
    const error = new NetworkError('wrapped', { cause })
    expect((error as { cause?: unknown }).cause).toBe(cause)
  })

  it('keeps subclass names for instanceof and error.name', () => {
    const error = new AllDeploymentsFailedError('max-attempts', 'all failed', [], 3)
    expect(error.name).toBe('AllDeploymentsFailedError')
    expect(error.reason).toBe('max-attempts')
    expect(error.attempts).toBe(3)
    expect(error.failures).toEqual([])
    expect(error.retryable).toBe(false)
  })

  it('attaches per-deployment failure metadata', () => {
    const failures = [
      {
        deploymentId: 'a',
        provider: 'openai',
        attempts: 1,
        startedAt: 100,
        durationMs: 12,
        code: 'provider_http_retryable',
        message: 'HTTP 500',
        status: 500,
        retryable: true,
        preExecution: false,
      },
      {
        deploymentId: 'b',
        provider: 'anthropic',
        attempts: 1,
        startedAt: 120,
        durationMs: 3,
        code: 'queue_overflow',
        message: 'full',
        retryable: false,
        preExecution: true,
      },
    ]
    const error = new AllDeploymentsFailedError('no-eligible', 'done', failures, 2)
    expect(error.failures).toHaveLength(2)
    expect(error.failures[0]?.deploymentId).toBe('a')
    expect(error.failures[1]?.preExecution).toBe(true)
  })

  it('recognizes library errors via isLlmError', () => {
    expect(isLlmError(new ConfigError('x'))).toBe(true)
    expect(isLlmError(new Error('plain'))).toBe(false)
    expect(isLlmError('string')).toBe(false)
  })

  it('builds RateLimitError retryAfterMs as an optional capped hint', () => {
    const withHint = new RateLimitError('limited', 1_000)
    expect(withHint.retryAfterMs).toBe(1_000)
    expect(withHint.retryable).toBe(true)
  })
})
