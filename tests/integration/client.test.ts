import { describe, expect, it } from 'vitest'
import { ResilientClient, asProviderError } from '../../src/client.js'
import type { TelemetryProviderError } from '../../src/client.js'
import { Router, RouterError } from '../../src/router.js'
import type { LLMProvider } from '../../src/router.js'
import { Semaphore } from '../../src/concurrency.js'
import { CircuitBreaker } from '../../src/circuit.js'
import { TimeoutError } from '../../src/timeout.js'
import { ProviderError } from '../../src/types.js'
import type { Attempt, LLMRequest, LLMResponse } from '../../src/types.js'

interface TestProvider extends LLMProvider {
  calls: () => number
}

function makeProvider(name: string, handler: (call: number) => Promise<LLMResponse>): TestProvider {
  let calls = 0
  return {
    name,
    async complete(_req: LLMRequest): Promise<LLMResponse> {
      calls++
      return handler(calls)
    },
    calls: () => calls,
  }
}

function ok(name: string, text = `hello from ${name}`): LLMResponse {
  return {
    text,
    provider: name,
    model: 'test-model',
    usage: { inputTokens: 10, outputTokens: 5 },
    latencyMs: 12,
  }
}

function request(model = 'test-model'): LLMRequest {
  return { model, messages: [{ role: 'user', content: 'hello' }] }
}

const fastRetry = { maxAttempts: 2, initialDelayMs: 1, jitter: 'none' } as const

async function expectFailure(promise: Promise<unknown>): Promise<TelemetryProviderError> {
  try {
    await promise
  } catch (err) {
    return err as TelemetryProviderError
  }
  throw new Error('expected the call to reject')
}

describe('ResilientClient', () => {
  it('returns the response plus one successful telemetry attempt', async () => {
    const a = makeProvider('A', () => Promise.resolve(ok('A')))
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a] }]),
    })
    const result = await client.complete(request())
    expect(result).toMatchObject({
      text: 'hello from A',
      provider: 'A',
      model: 'test-model',
      usage: { inputTokens: 10, outputTokens: 5 },
      latencyMs: 12,
    })
    expect(result.telemetry).toEqual([
      { provider: 'A', attempt: 1, latencyMs: expect.any(Number), ok: true },
    ])
    expect(result.telemetry[0]!.latencyMs).toBeGreaterThanOrEqual(0)
  })

  it('retries a rate-limited provider until it succeeds', async () => {
    const a = makeProvider('A', (call) =>
      call <= 2
        ? Promise.reject(ProviderError.rateLimit('A is throttled'))
        : Promise.resolve(ok('A'))
    )
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a] }]),
      retry: { maxAttempts: 3, initialDelayMs: 1, jitter: 'none' },
    })
    const result = await client.complete(request())
    expect(result.text).toBe('hello from A')
    expect(a.calls()).toBe(3)
    expect(result.telemetry.map((t) => [t.provider, t.attempt, t.ok])).toEqual([
      ['A', 1, false],
      ['A', 2, false],
      ['A', 3, true],
    ])
    expect(result.telemetry[0]!.errorCode).toBe('rate_limit')
    expect(result.telemetry[0]!.error).toBe('A is throttled')
    expect(result.telemetry[2]!.errorCode).toBeUndefined()
  })

  it('fails over to the next provider when retries are exhausted', async () => {
    const a = makeProvider('A', () => Promise.reject(ProviderError.rateLimit('A is throttled')))
    const b = makeProvider('B', () => Promise.resolve(ok('B')))
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a, b] }]),
      retry: fastRetry,
    })
    const result = await client.complete(request())
    expect(result.provider).toBe('B')
    expect(result.text).toBe('hello from B')
    expect(a.calls()).toBe(2)
    expect(b.calls()).toBe(1)
    expect(result.telemetry.map((t) => t.provider)).toEqual(['A', 'A', 'B'])
    expect(result.telemetry.map((t) => t.attempt)).toEqual([1, 2, 1])
    expect(result.telemetry.map((t) => t.ok)).toEqual([false, false, true])
  })

  it('skips a provider whose circuit breaker is open (A.complete not called)', async () => {
    const a = makeProvider('A', () => Promise.reject(ProviderError.rateLimit('A is throttled')))
    const b = makeProvider('B', () => Promise.resolve(ok('B')))
    const breakers = new Map<string, CircuitBreaker>()
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a, b] }]),
      retry: fastRetry,
      breakers,
      breakerDefaults: { failureThreshold: 2, cooldownMs: 60_000 },
    })

    const first = await client.complete(request()) // A fails twice → breaker opens, B answers
    expect(first.provider).toBe('B')
    expect(a.calls()).toBe(2)
    expect(breakers.get('A')!.state).toBe('open')

    const second = await client.complete(request()) // A is skipped entirely
    expect(second.provider).toBe('B')
    expect(a.calls()).toBe(2) // no additional calls to A
    expect(b.calls()).toBe(2)

    const skipped: Attempt | undefined = second.telemetry.find((t) => t.provider === 'A')
    expect(skipped).toMatchObject({
      provider: 'A',
      attempt: 0,
      ok: false,
      errorCode: 'overloaded',
    })
  })

  it('invalid_request on the first provider throws without trying the next', async () => {
    const a = makeProvider('A', () => Promise.reject(ProviderError.invalidRequest('bad payload')))
    const b = makeProvider('B', () => Promise.resolve(ok('B')))
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a, b] }]),
    })
    const error = await expectFailure(client.complete(request()))
    expect(error).toBeInstanceOf(ProviderError)
    expect(error.code).toBe('invalid_request')
    expect(error.retryable).toBe(false)
    expect(b.calls()).toBe(0)
    expect(error.telemetry).toEqual([
      {
        provider: 'A',
        attempt: 1,
        latencyMs: expect.any(Number),
        ok: false,
        errorCode: 'invalid_request',
        error: 'bad payload',
      },
    ])
  })

  it('throws the last provider error with full telemetry when all providers fail', async () => {
    const a = makeProvider('A', () => Promise.reject(ProviderError.rateLimit('A is throttled')))
    const b = makeProvider('B', () => Promise.reject(ProviderError.server('B exploded')))
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a, b] }]),
      retry: fastRetry,
    })
    const error = await expectFailure(client.complete(request()))
    expect(error.code).toBe('server')
    expect(error.message).toBe('B exploded')
    expect(error.telemetry).toHaveLength(4)
    expect(error.telemetry.map((t) => t.provider)).toEqual(['A', 'A', 'B', 'B'])
    expect(error.telemetry.every((t) => !t.ok)).toBe(true)
    expect(error.telemetry[3]!.errorCode).toBe('server')
  })

  it('timeouts fail over to the next provider and are recorded as timeout attempts', async () => {
    const a = makeProvider('A', () => new Promise<LLMResponse>(() => {})) // hangs forever
    const b = makeProvider('B', () => Promise.resolve(ok('B')))
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a, b] }]),
      defaultTimeoutMs: 25,
    })
    const result = await client.complete(request())
    expect(result.provider).toBe('B')
    expect(a.calls()).toBe(1)
    expect(result.telemetry[0]).toMatchObject({
      provider: 'A',
      attempt: 1,
      ok: false,
      errorCode: 'timeout',
      latencyMs: 25,
    })
    expect(result.telemetry[1]!.ok).toBe(true)
  })

  it('a per-request timeoutMs overrides defaultTimeoutMs', async () => {
    const a = makeProvider('A', () => new Promise<LLMResponse>(() => {}))
    const b = makeProvider('B', () => Promise.resolve(ok('B')))
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a, b] }]),
      defaultTimeoutMs: 60_000,
    })
    const startedAt = Date.now()
    const result = await client.complete({ ...request(), timeoutMs: 20 })
    expect(result.provider).toBe('B')
    expect(Date.now() - startedAt).toBeLessThan(5_000)
    expect(result.telemetry[0]!.errorCode).toBe('timeout')
  })

  it('an AbortSignal cancels a hanging call with a canceled error', async () => {
    const a = makeProvider('A', () => new Promise<LLMResponse>(() => {}))
    const b = makeProvider('B', () => Promise.resolve(ok('B')))
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a, b] }]),
    })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 15)
    const error = await expectFailure(client.complete(request(), { signal: controller.signal }))
    expect(error.code).toBe('canceled')
    expect(error.retryable).toBe(false)
    expect(a.calls()).toBe(1)
    expect(b.calls()).toBe(0) // cancellation never fails over
    expect(error.telemetry[0]).toMatchObject({
      provider: 'A',
      attempt: 1,
      ok: false,
      errorCode: 'canceled',
    })
  })

  it('aborting during the retry backoff fails fast instead of failing over', async () => {
    const a = makeProvider('A', () => Promise.reject(ProviderError.rateLimit('A is throttled')))
    const b = makeProvider('B', () => Promise.resolve(ok('B')))
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a, b] }]),
      retry: { maxAttempts: 3, initialDelayMs: 30, jitter: 'none' },
    })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 10)
    const error = await expectFailure(client.complete(request(), { signal: controller.signal }))
    expect(error.code).toBe('canceled')
    expect(a.calls()).toBe(1)
    expect(b.calls()).toBe(0)
  })

  it('a call whose signal is already aborted rejects immediately', async () => {
    const a = makeProvider('A', () => Promise.resolve(ok('A')))
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a] }]),
    })
    const controller = new AbortController()
    controller.abort()
    const error = await expectFailure(client.complete(request(), { signal: controller.signal }))
    expect(error.code).toBe('canceled')
    expect(a.calls()).toBe(0)
    expect(error.telemetry).toEqual([])
  })

  it('limits provider concurrency across parallel calls', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const a = makeProvider('A', async () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 6))
      inFlight--
      return ok('A')
    })
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a] }]),
      concurrencyDefault: 2,
    })
    const results = await Promise.all(Array.from({ length: 5 }, () => client.complete(request())))
    expect(maxInFlight).toBe(2)
    expect(a.calls()).toBe(5)
    expect(results.every((r) => r.provider === 'A')).toBe(true)
    expect(results.every((r) => r.telemetry.length === 1)).toBe(true)
  })

  it('defaults to a concurrency limit of 4', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const a = makeProvider('A', async () => {
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 6))
      inFlight--
      return ok('A')
    })
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a] }]),
    })
    await Promise.all(Array.from({ length: 8 }, () => client.complete(request())))
    expect(maxInFlight).toBe(4)
  })

  it('uses a shared semaphore passed via the concurrency map', async () => {
    const a = makeProvider('A', () => Promise.resolve(ok('A')))
    const semaphore = new Semaphore(1)
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a] }]),
      concurrency: new Map([['A', semaphore]]),
    })
    await client.complete(request())
    expect(semaphore.active).toBe(0)
    expect(a.calls()).toBe(1)
  })

  it('supports resolver-object breaker and semaphore sources', async () => {
    const a = makeProvider('A', () => Promise.resolve(ok('A')))
    const sharedBreaker = new CircuitBreaker()
    const sharedSemaphore = new Semaphore(2)
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a] }]),
      breakers: { get: () => sharedBreaker },
      concurrency: { get: () => sharedSemaphore },
    })
    const result = await client.complete(request())
    expect(result.provider).toBe('A')
    expect(sharedBreaker.metrics.successes).toBe(1)
    expect(sharedSemaphore.active).toBe(0)
  })

  it('unknown (non-ProviderError) provider failures still fail over', async () => {
    const a = makeProvider('A', () => Promise.reject(new Error('plain failure')))
    const b = makeProvider('B', () => Promise.resolve(ok('B')))
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a, b] }]),
      retry: fastRetry,
    })
    const result = await client.complete(request())
    expect(result.provider).toBe('B')
    expect(a.calls()).toBe(2)
    expect(result.telemetry[0]!.errorCode).toBe('unknown')
    expect(result.telemetry[0]!.error).toBe('plain failure')
  })

  it('propagates RouterError for an unknown model', async () => {
    const a = makeProvider('A', () => Promise.resolve(ok('A')))
    const client = new ResilientClient({
      router: new Router([{ model: 'test-model', providers: [a] }]),
    })
    const error = await expectFailure(client.complete(request('other-model')))
    expect(error).toBeInstanceOf(RouterError)
    expect(error.message).toContain('other-model')
  })

  it('throws a typed error when the router returns an empty chain', async () => {
    const fakeRouter = { route: () => ({ providers: [], matched: true, viaDefault: false }) }
    const client = new ResilientClient({
      router: fakeRouter as unknown as Router,
    })
    const error = await expectFailure(client.complete(request()))
    expect(error).toBeInstanceOf(ProviderError)
    expect(error.code).toBe('unknown')
    expect(error.message).toContain('no provider available')
  })

  it('rejects invalid constructor options', () => {
    const router = new Router([
      { model: 'test-model', providers: [makeProvider('A', () => Promise.resolve(ok('A')))] },
    ])
    expect(() => new ResilientClient({ router: undefined as unknown as Router })).toThrow(TypeError)
    expect(() => new ResilientClient({ router, defaultTimeoutMs: 0 })).toThrow(TypeError)
    expect(() => new ResilientClient({ router, defaultTimeoutMs: -5 })).toThrow(TypeError)
    expect(() => new ResilientClient({ router, concurrencyDefault: 0 })).toThrow(TypeError)
  })
})

describe('asProviderError', () => {
  it('passes ProviderError through unchanged', () => {
    const original = ProviderError.server('down')
    expect(asProviderError(original)).toBe(original)
  })

  it('classifies TimeoutError as a non-retryable timeout', () => {
    const error = asProviderError(new TimeoutError('provider "A" timed out after 25ms'))
    expect(error).toBeInstanceOf(ProviderError)
    expect(error.code).toBe('timeout')
    expect(error.retryable).toBe(false)
    expect(error.cause).toBeInstanceOf(TimeoutError)
  })

  it('wraps unknown errors as retryable unknown', () => {
    const error = asProviderError(new Error('plain'))
    expect(error.code).toBe('unknown')
    expect(error.retryable).toBe(true)
    expect(error.message).toBe('plain')
  })

  it('stringifies non-error throws', () => {
    const error = asProviderError('just a string')
    expect(error.code).toBe('unknown')
    expect(error.message).toBe('just a string')
  })
})
