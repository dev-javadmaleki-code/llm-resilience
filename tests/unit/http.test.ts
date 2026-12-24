import { describe, expect, it } from 'vitest'
import {
  LlmResilienceError,
  NetworkError,
  ProviderHttpError,
  ProviderProtocolError,
  RateLimitError,
  RequestAbortedError,
  RetryableHttpError,
  classifyTransportError,
  httpErrorFromResponse,
  isRetryableStatus,
  parseJsonBody,
  parseRetryAfter,
} from '../../src/index.js'

describe('parseRetryAfter', () => {
  it('parses delay-seconds values', () => {
    expect(parseRetryAfter('120', 0)).toBe(120_000)
    expect(parseRetryAfter('0', 0)).toBe(0)
    expect(parseRetryAfter('  7 ', 0)).toBe(7_000)
  })

  it('parses HTTP-date values relative to now', () => {
    const now = Date.UTC(2025, 0, 15, 12, 0, 0)
    expect(parseRetryAfter(new Date(now + 30_000).toUTCString(), now)).toBe(30_000)
    // Dates in the past clamp to zero ("retry now").
    expect(parseRetryAfter(new Date(now - 60_000).toUTCString(), now)).toBe(0)
  })

  it('returns null for missing or invalid values', () => {
    expect(parseRetryAfter(null, 0)).toBeNull()
    expect(parseRetryAfter('', 0)).toBeNull()
    expect(parseRetryAfter('soon', 0)).toBeNull()
    expect(parseRetryAfter('1.5', 0)).toBeNull()
    expect(parseRetryAfter('-10', 0)).toBeNull()
  })
})

describe('isRetryableStatus', () => {
  it('classifies 429/500/529/503/408/502/504/425 as retryable by default', () => {
    for (const status of [408, 425, 429, 500, 502, 503, 504, 529]) {
      expect(isRetryableStatus(status)).toBe(true)
    }
  })

  it('classifies 400/401/403/404/422 as non-retryable by default', () => {
    for (const status of [400, 401, 403, 404, 422]) {
      expect(isRetryableStatus(status)).toBe(false)
    }
  })

  it('honors a custom retryable-status list', () => {
    expect(isRetryableStatus(500, [500])).toBe(true)
    expect(isRetryableStatus(503, [500])).toBe(false)
  })
})

describe('httpErrorFromResponse', () => {
  it('maps 429 to RateLimitError with the parsed and capped Retry-After', () => {
    const error = httpErrorFromResponse(429, '5', '{"error":{"message":"slow down"}}', {
      maxRetryAfterMs: 10_000,
    })
    expect(error).toBeInstanceOf(RateLimitError)
    expect((error as RateLimitError).retryAfterMs).toBe(5_000)
    expect(error.message).toContain('slow down')
  })

  it('caps Retry-After at maxRetryAfterMs', () => {
    const error = httpErrorFromResponse(429, '120', '', { maxRetryAfterMs: 1_000 })
    expect(error).toBeInstanceOf(RateLimitError)
    expect((error as RateLimitError).retryAfterMs).toBe(1_000)
  })

  it('omits retryAfterMs when no Retry-After header exists', () => {
    const error = httpErrorFromResponse(429, null, '', {})
    expect(error).toBeInstanceOf(RateLimitError)
    expect((error as RateLimitError).retryAfterMs).toBeUndefined()
  })

  it('maps retryable statuses to RetryableHttpError with the body attached', () => {
    const error = httpErrorFromResponse(529, null, '{"error":{"message":"overloaded"}}')
    expect(error).toBeInstanceOf(RetryableHttpError)
    expect(error.retryable).toBe(true)
    expect((error as RetryableHttpError).status).toBe(529)
    expect((error as RetryableHttpError).body).toContain('overloaded')
    expect(error.message).toContain('overloaded')
  })

  it('maps non-retryable statuses to ProviderHttpError', () => {
    const error = httpErrorFromResponse(401, null, '{"error":{"message":"bad key"}}')
    expect(error).toBeInstanceOf(ProviderHttpError)
    expect(error.retryable).toBe(false)
    expect((error as ProviderHttpError).status).toBe(401)
  })

  it('respects a custom retryable-status list', () => {
    const error = httpErrorFromResponse(403, null, '', { retryableStatuses: [403] })
    expect(error).toBeInstanceOf(RetryableHttpError)
  })

  it('truncates very large bodies', () => {
    const huge = 'x'.repeat(10_000)
    const error = httpErrorFromResponse(500, null, huge)
    expect((error as RetryableHttpError).body?.length).toBeLessThan(600)
  })

  it('summarizes non-JSON bodies without crashing', () => {
    const error = httpErrorFromResponse(503, null, 'Service Unavailable (plain text)')
    expect(error).toBeInstanceOf(RetryableHttpError)
    expect(error.message).toContain('HTTP 503')
  })
})

describe('classifyTransportError', () => {
  it('passes through library errors untouched', () => {
    const original = new ProviderProtocolError('keep me')
    expect(classifyTransportError(original)).toBe(original)
  })

  it('maps fetch TypeError to NetworkError (retryable)', () => {
    const error = classifyTransportError(new TypeError('fetch failed'))
    expect(error).toBeInstanceOf(NetworkError)
    expect(error.retryable).toBe(true)
    expect(error.message).toContain('fetch failed')
  })

  it('maps AbortError DOMExceptions to RequestAbortedError', () => {
    const abort = new DOMException('This operation was aborted', 'AbortError')
    const error = classifyTransportError(abort)
    expect(error).toBeInstanceOf(RequestAbortedError)
    expect(error.retryable).toBe(false)
  })

  it('wraps non-Error rejections as NetworkError', () => {
    const error = classifyTransportError('boom')
    expect(error).toBeInstanceOf(NetworkError)
    expect(error.message).toContain('boom')
  })
})

describe('parseJsonBody', () => {
  it('parses valid JSON', () => {
    expect(parseJsonBody('{"ok":true}', 'openai')).toEqual({ ok: true })
  })

  it('rejects empty bodies with a typed protocol error', () => {
    expect(() => parseJsonBody('   ', 'openai')).toThrow(ProviderProtocolError)
    expect(() => parseJsonBody('', 'openai')).toThrow(/empty response body/)
  })

  it('rejects invalid JSON with a truncated body preview', () => {
    try {
      parseJsonBody('{"broken":', 'gemini')
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(ProviderProtocolError)
      expect((error as LlmResilienceError).message).toContain('gemini')
      expect((error as LlmResilienceError).message).toContain('{"broken":')
    }
  })
})
