import { describe, expect, it } from 'vitest'
import { CircuitBreaker } from '../../src/circuit.js'

function fakeClock(start = 1_000) {
  let t = start
  return {
    advance: (ms: number) => {
      t += ms
    },
    now: () => t,
  }
}

function rateLimitError() {
  return new Error('429 too many requests')
}

describe('CircuitBreaker', () => {
  it('starts closed and executable', () => {
    const breaker = new CircuitBreaker()
    expect(breaker.state).toBe('closed')
    expect(breaker.canExecute()).toBe(true)
    expect(breaker.metrics.failures).toBe(0)
    expect(breaker.metrics.successes).toBe(0)
  })

  it('opens after failureThreshold consecutive failures', () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3 })
    breaker.recordFailure(rateLimitError())
    breaker.recordFailure(rateLimitError())
    expect(breaker.state).toBe('closed')
    breaker.recordFailure(rateLimitError())
    expect(breaker.state).toBe('open')
  })

  it('rejects execution while open', () => {
    const clock = fakeClock()
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 10_000, now: clock.now })
    breaker.recordFailure(rateLimitError())
    expect(breaker.state).toBe('open')
    expect(breaker.canExecute()).toBe(false)
    expect(breaker.canExecute()).toBe(false)
  })

  it('stays open until cooldownMs elapses, then lazily becomes half-open', () => {
    const clock = fakeClock()
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 5_000, now: clock.now })
    breaker.recordFailure(rateLimitError())
    clock.advance(4_999)
    expect(breaker.state).toBe('open') // state only changes via canExecute
    expect(breaker.canExecute()).toBe(false)
    expect(breaker.state).toBe('open')
    clock.advance(1)
    expect(breaker.canExecute()).toBe(true)
    expect(breaker.state).toBe('half-open')
  })

  it('half-open admits one probe and blocks a second (halfOpenMax 1)', () => {
    const clock = fakeClock()
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 5_000, now: clock.now })
    breaker.recordFailure(rateLimitError())
    clock.advance(5_000)
    expect(breaker.canExecute()).toBe(true)
    expect(breaker.state).toBe('half-open')
    expect(breaker.canExecute()).toBe(false) // probe slot taken
  })

  it('half-open admits up to halfOpenMax concurrent probes', () => {
    const clock = fakeClock()
    const breaker = new CircuitBreaker({
      failureThreshold: 1,
      cooldownMs: 5_000,
      halfOpenMax: 2,
      now: clock.now,
    })
    breaker.recordFailure(rateLimitError())
    clock.advance(5_000)
    expect(breaker.canExecute()).toBe(true)
    expect(breaker.canExecute()).toBe(true)
    expect(breaker.canExecute()).toBe(false)
  })

  it('a successful probe closes the breaker and resets failures', () => {
    const clock = fakeClock()
    const breaker = new CircuitBreaker({ failureThreshold: 2, cooldownMs: 5_000, now: clock.now })
    breaker.recordFailure(rateLimitError())
    breaker.recordFailure(rateLimitError())
    expect(breaker.state).toBe('open')
    clock.advance(5_000)
    expect(breaker.canExecute()).toBe(true)
    expect(breaker.state).toBe('half-open')
    breaker.recordSuccess()
    expect(breaker.state).toBe('closed')
    expect(breaker.metrics.failures).toBe(0)
    expect(breaker.metrics.successes).toBe(1)
    expect(breaker.canExecute()).toBe(true)
  })

  it('a failed probe re-opens the breaker with a fresh cooldown', () => {
    const clock = fakeClock()
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 5_000, now: clock.now })
    breaker.recordFailure(rateLimitError())
    clock.advance(5_000)
    expect(breaker.canExecute()).toBe(true)
    expect(breaker.state).toBe('half-open')
    breaker.recordFailure(rateLimitError())
    expect(breaker.state).toBe('open')
    clock.advance(4_999)
    expect(breaker.canExecute()).toBe(false) // new cooldown not yet elapsed
    clock.advance(1)
    expect(breaker.canExecute()).toBe(true)
    expect(breaker.state).toBe('half-open')
  })

  it('failureFilter ignores failures it does not count', () => {
    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      failureFilter: (err) => err instanceof Error && err.message.includes('429'),
    })
    breaker.recordFailure(new Error('500 server error')) // not counted
    breaker.recordFailure(rateLimitError())
    expect(breaker.metrics.failures).toBe(1)
    expect(breaker.state).toBe('closed')
    breaker.recordFailure(new Error('canceled by user')) // not counted
    expect(breaker.metrics.failures).toBe(1)
    breaker.recordFailure(rateLimitError())
    expect(breaker.metrics.failures).toBe(2)
    expect(breaker.state).toBe('open')
  })

  it('a success resets the consecutive failure counter', () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3 })
    breaker.recordFailure(rateLimitError())
    breaker.recordFailure(rateLimitError())
    breaker.recordSuccess()
    expect(breaker.metrics.failures).toBe(0)
    breaker.recordFailure(rateLimitError())
    expect(breaker.state).toBe('closed') // only 1 consecutive failure
    expect(breaker.metrics.successes).toBe(1)
  })

  it('alternating failures and successes never open the breaker', () => {
    const breaker = new CircuitBreaker({ failureThreshold: 2 })
    for (let i = 0; i < 10; i++) {
      breaker.recordFailure(rateLimitError())
      breaker.recordSuccess()
    }
    expect(breaker.state).toBe('closed')
    expect(breaker.metrics.failures).toBe(0)
    expect(breaker.metrics.successes).toBe(10)
  })

  it('success recorded while open does not close the breaker', () => {
    const clock = fakeClock()
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 5_000, now: clock.now })
    breaker.recordFailure(rateLimitError())
    expect(breaker.state).toBe('open')
    breaker.recordSuccess() // late outcome from an in-flight request
    expect(breaker.state).toBe('open')
    expect(breaker.metrics.successes).toBe(1)
  })

  it('metrics report state and lastStateChangeAt', () => {
    const clock = fakeClock()
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 5_000, now: clock.now })
    expect(breaker.metrics.lastStateChangeAt).toBe(1_000)
    clock.advance(100)
    breaker.recordFailure(rateLimitError())
    expect(breaker.metrics).toMatchObject({
      state: 'open',
      failures: 1,
      lastStateChangeAt: 1_100,
    })
    clock.advance(5_000)
    breaker.canExecute()
    expect(breaker.metrics.state).toBe('half-open')
    expect(breaker.metrics.lastStateChangeAt).toBe(6_100)
    breaker.recordSuccess()
    expect(breaker.metrics.state).toBe('closed')
    expect(breaker.metrics.lastStateChangeAt).toBe(6_100)
  })

  it('recordFailure counts by default for every error', () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1 })
    breaker.recordFailure(undefined)
    expect(breaker.state).toBe('open')
  })

  it('rejects invalid constructor options', () => {
    expect(() => new CircuitBreaker({ failureThreshold: 0 })).toThrow(TypeError)
    expect(() => new CircuitBreaker({ failureThreshold: 1.5 })).toThrow(TypeError)
    expect(() => new CircuitBreaker({ cooldownMs: -1 })).toThrow(TypeError)
    expect(() => new CircuitBreaker({ halfOpenMax: 0 })).toThrow(TypeError)
  })
})
