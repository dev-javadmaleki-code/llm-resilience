import { describe, expect, it } from 'vitest'
import * as fc from 'fast-check'
import { ProviderError, classifyHttpStatus } from '../../src/types.js'

describe('classifyHttpStatus', () => {
  it('maps 429 to rate_limit', () => {
    expect(classifyHttpStatus(429)).toBe('rate_limit')
  })

  it('maps 408 to timeout', () => {
    expect(classifyHttpStatus(408)).toBe('timeout')
  })

  it.each([400, 409, 413, 422])('maps %i to invalid_request', (status) => {
    expect(classifyHttpStatus(status)).toBe('invalid_request')
  })

  it.each([500, 502, 503, 599])('maps %i to server', (status) => {
    expect(classifyHttpStatus(status)).toBe('server')
  })

  it.each([200, 201, 301, 401, 403, 404, 418, 499])('maps %i to unknown', (status) => {
    expect(classifyHttpStatus(status)).toBe('unknown')
  })

  it('classifies every 5xx status as server (property)', () => {
    fc.assert(
      fc.property(fc.integer({ min: 500, max: 599 }), (status) => {
        expect(classifyHttpStatus(status)).toBe('server')
      })
    )
  })

  it('classifies non-4xx/5xx statuses as unknown (property)', () => {
    fc.assert(
      fc.property(
        fc
          .integer({ min: 100, max: 499 })
          .filter(
            (s) => s !== 400 && s !== 408 && s !== 409 && s !== 413 && s !== 422 && s !== 429
          ),
        (status) => {
          expect(classifyHttpStatus(status)).toBe('unknown')
        }
      )
    )
  })
})

describe('ProviderError', () => {
  it('is an Error with name, message, code and retryable', () => {
    const err = new ProviderError('boom', 'server', true)
    expect(err).toBeInstanceOf(Error)
    expect(err.name).toBe('ProviderError')
    expect(err.message).toBe('boom')
    expect(err.code).toBe('server')
    expect(err.retryable).toBe(true)
  })

  it('rateLimit() sets code rate_limit and retryable', () => {
    const err = ProviderError.rateLimit('slow down')
    expect(err.code).toBe('rate_limit')
    expect(err.retryable).toBe(true)
    expect(err.message).toBe('slow down')
  })

  it('timeout() sets code timeout and is not retryable', () => {
    const err = ProviderError.timeout('too slow')
    expect(err.code).toBe('timeout')
    expect(err.retryable).toBe(false)
    expect(err.message).toBe('too slow')
  })

  it('overloaded() sets code overloaded and retryable', () => {
    const err = ProviderError.overloaded()
    expect(err.code).toBe('overloaded')
    expect(err.retryable).toBe(true)
    expect(err.message.length).toBeGreaterThan(0)
  })

  it('network() sets code network and retryable', () => {
    const err = ProviderError.network()
    expect(err.code).toBe('network')
    expect(err.retryable).toBe(true)
  })

  it('server() sets code server and retryable', () => {
    const err = ProviderError.server()
    expect(err.code).toBe('server')
    expect(err.retryable).toBe(true)
  })

  it('invalidRequest() sets code invalid_request and is not retryable', () => {
    const err = ProviderError.invalidRequest('bad payload')
    expect(err.code).toBe('invalid_request')
    expect(err.retryable).toBe(false)
    expect(err.message).toBe('bad payload')
  })

  it('canceled() sets code canceled and is not retryable', () => {
    const err = ProviderError.canceled()
    expect(err.code).toBe('canceled')
    expect(err.retryable).toBe(false)
  })

  it('preserves the cause when provided', () => {
    const cause = new Error('socket hang up')
    const err = new ProviderError('connection reset', 'network', true, cause)
    expect(err.cause).toBe(cause)
  })

  it('has no cause when none is provided', () => {
    const err = ProviderError.server('oops')
    expect(err.cause).toBeUndefined()
  })

  it('defaults to a non-empty message for every static helper', () => {
    const helpers = [
      ProviderError.rateLimit(),
      ProviderError.timeout(),
      ProviderError.overloaded(),
      ProviderError.network(),
      ProviderError.server(),
      ProviderError.invalidRequest(),
      ProviderError.canceled(),
    ]
    for (const err of helpers) {
      expect(err.message.length).toBeGreaterThan(0)
      expect(err.name).toBe('ProviderError')
    }
  })
})
