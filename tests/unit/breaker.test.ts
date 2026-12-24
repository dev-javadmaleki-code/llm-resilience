import { describe, expect, it } from 'vitest'
import { CircuitBreaker, defaultTimeSource } from '../../src/index.js'
import type { BreakerStateChangeEvent } from '../../src/index.js'

const baseOptions = {
  failureRateThreshold: 0.5,
  minimumThroughput: 4,
  rollingWindowMs: 10_000,
  recoveryTimeoutMs: 5_000,
  halfOpenMaxConcurrentProbes: 1,
  time: defaultTimeSource,
}

const makeBreaker = (
  overrides: Partial<ConstructorParameters<typeof CircuitBreaker>[1]> = {},
  events?: BreakerStateChangeEvent[]
) =>
  new CircuitBreaker('d1', {
    ...baseOptions,
    onStateChange: events
      ? (event) => {
          events.push(event)
        }
      : undefined,
    ...overrides,
  })

describe('CircuitBreaker', () => {
  it('opens when the failure rate reaches the threshold exactly', () => {
    const breaker = makeBreaker()
    let now = 0
    for (let i = 0; i < 10; i++) {
      breaker.onSuccess(now)
      breaker.onFailure(now)
      now += 100
    }
    // 50% failure rate, 20 requests: exactly at the 0.5 threshold.
    const snapshot = breaker.snapshot(now)
    expect(snapshot.state).toBe('open')
    expect(snapshot.requests).toBe(20)
    expect(snapshot.failureRate).toBeCloseTo(0.5, 5)
  })

  it('requires minimum throughput before evaluating the failure rate', () => {
    const breaker = makeBreaker({ minimumThroughput: 10 })
    for (let i = 0; i < 9; i++) {
      breaker.onFailure(i * 100)
    }
    expect(breaker.snapshot(900).state).toBe('closed')
    breaker.onFailure(1_000)
    expect(breaker.snapshot(1_000).state).toBe('open')
  })

  it('stays closed when the failure rate is under the threshold', () => {
    const breaker = makeBreaker()
    let now = 0
    for (let i = 0; i < 20; i++) {
      // 3 successes per failure: 25% < 50%.
      breaker.onSuccess(now)
      now += 10
      breaker.onSuccess(now)
      now += 10
      breaker.onSuccess(now)
      now += 10
      breaker.onFailure(now)
      now += 10
    }
    expect(breaker.snapshot(now).state).toBe('closed')
    expect(breaker.snapshot(now).failureRate).toBeCloseTo(0.25, 5)
  })

  it('opens when the failure rate crosses the threshold and blocks execution', () => {
    const breaker = makeBreaker()
    let now = 0
    for (let i = 0; i < 4; i++) {
      breaker.onFailure(now)
      now += 100
    }
    expect(breaker.tryAcquire(now)).toEqual({ allowed: false, probe: false, state: 'open' })
    const snapshot = breaker.snapshot(now)
    expect(snapshot.state).toBe('open')
    expect(snapshot.openedAt).toBe(300)
    expect(snapshot.nextHalfOpenAt).toBe(300 + 5_000)
    expect(snapshot.failureRate).toBe(1)
    expect(snapshot.requests).toBe(4)
  })

  it('keeps the window sliding: old failures expire and the breaker heals', () => {
    const breaker = makeBreaker({ rollingWindowMs: 1_000, minimumThroughput: 2 })
    // Two failures at t=0..10 trip the breaker (rate 1.0, volume 2).
    breaker.onFailure(0)
    breaker.onFailure(10)
    expect(breaker.snapshot(10).state).toBe('open')
    // Half-open at t >= 10 + recovery; probe succeeds -> closed with a fresh window.
    expect(breaker.tryAcquire(10_010).allowed).toBe(true)
    breaker.onSuccess(10_020)
    expect(breaker.snapshot(10_020).state).toBe('closed')
    // A single new failure at t=20000 does not count the expired t=0/10 buckets.
    breaker.onFailure(20_000)
    expect(breaker.snapshot(20_000).state).toBe('closed')
    expect(breaker.snapshot(20_000).requests).toBe(1)
  })

  it('transitions open -> half-open after cooldown, and probe success closes it', () => {
    const events: BreakerStateChangeEvent[] = []
    const breaker = makeBreaker({}, events)
    for (let i = 0; i < 4; i++) breaker.onFailure(i * 100)
    expect(breaker.snapshot(300).state).toBe('open')
    // Still open during cooldown.
    expect(breaker.tryAcquire(300 + 4_999).allowed).toBe(false)
    // Cooldown elapsed: the request is admitted as a half-open probe.
    const ticket = breaker.tryAcquire(300 + 5_000)
    expect(ticket).toEqual({ allowed: true, probe: true, state: 'half-open' })
    expect(breaker.snapshot(5_300).state).toBe('half-open')
    breaker.onSuccess(5_400)
    expect(breaker.snapshot(5_400).state).toBe('closed')
    // Window was reset on close.
    expect(breaker.snapshot(5_400).requests).toBe(0)
    const transitions = events.map((event) => `${event.from}->${event.to}`)
    expect(transitions).toEqual(['closed->open', 'open->half-open', 'half-open->closed'])
    expect(events[2]?.reason).toBe('half-open-success')
  })

  it('re-opens when a half-open probe fails (recovery only via probe success)', () => {
    const events: BreakerStateChangeEvent[] = []
    const breaker = makeBreaker({}, events)
    for (let i = 0; i < 4; i++) breaker.onFailure(i * 100)
    expect(breaker.tryAcquire(5_300).allowed).toBe(true) // probe
    breaker.onFailure(5_400)
    expect(breaker.snapshot(5_400).state).toBe('open')
    expect(breaker.snapshot(5_400).openedAt).toBe(5_400)
    expect(events.at(-1)).toMatchObject({
      from: 'half-open',
      to: 'open',
      reason: 'half-open-failure',
    })
    // The next probe only after a fresh cooldown.
    expect(breaker.tryAcquire(5_400 + 4_999).allowed).toBe(false)
    expect(breaker.tryAcquire(5_400 + 5_000).allowed).toBe(true)
  })

  it('limits concurrent half-open probes', () => {
    const breaker = makeBreaker({ halfOpenMaxConcurrentProbes: 2 })
    for (let i = 0; i < 4; i++) breaker.onFailure(i * 100)
    const first = breaker.tryAcquire(6_000)
    const second = breaker.tryAcquire(6_000)
    expect(first.probe).toBe(true)
    expect(second.probe).toBe(true)
    expect(breaker.tryAcquire(6_000)).toEqual({ allowed: false, probe: false, state: 'half-open' })
    expect(breaker.snapshot(6_000).inFlightProbes).toBe(2)
    // Completing one probe frees a slot.
    breaker.onSuccess(6_100) // first success closes the breaker entirely
    expect(breaker.snapshot(6_100).state).toBe('closed')
  })

  it('releaseProbe frees a slot without recording an outcome', () => {
    const breaker = makeBreaker()
    for (let i = 0; i < 4; i++) breaker.onFailure(i * 100)
    expect(breaker.tryAcquire(6_000).probe).toBe(true)
    expect(breaker.snapshot(6_000).inFlightProbes).toBe(1)
    breaker.releaseProbe()
    expect(breaker.snapshot(6_000).inFlightProbes).toBe(0)
    expect(breaker.snapshot(6_000).state).toBe('half-open')
    expect(breaker.tryAcquire(6_000).probe).toBe(true)
  })

  it('wouldAllow mirrors tryAcquire without mutating state', () => {
    const breaker = makeBreaker()
    expect(breaker.wouldAllow(0)).toBe(true)
    for (let i = 0; i < 4; i++) breaker.onFailure(i * 100)
    expect(breaker.wouldAllow(1_000)).toBe(false)
    expect(breaker.wouldAllow(5_300)).toBe(true)
    // wouldAllow did not transition the breaker: still reported open.
    expect(breaker.snapshot(5_300).state).toBe('open')
    // But tryAcquire at the same time lazily transitions to half-open.
    expect(breaker.tryAcquire(5_300).state).toBe('half-open')
  })

  it('does not evaluate transitions to open while already open', () => {
    const events: BreakerStateChangeEvent[] = []
    const breaker = makeBreaker({}, events)
    for (let i = 0; i < 4; i++) breaker.onFailure(i * 100)
    expect(events).toHaveLength(1)
    // Late failures recorded while open do not re-emit open transitions.
    breaker.onFailure(400)
    expect(events).toHaveLength(1)
    expect(breaker.snapshot(400).failures).toBe(5)
  })

  it('reports success counts and rates in the snapshot', () => {
    const breaker = makeBreaker({ minimumThroughput: 6 })
    breaker.onSuccess(0)
    breaker.onSuccess(10)
    breaker.onFailure(20)
    const snapshot = breaker.snapshot(30)
    expect(snapshot.successes).toBe(2)
    expect(snapshot.failures).toBe(1)
    expect(snapshot.requests).toBe(3)
    expect(snapshot.failureRate).toBeCloseTo(1 / 3, 5)
  })

  it('never opens when disabled', () => {
    const breaker = makeBreaker({ disabled: true })
    for (let i = 0; i < 50; i++) breaker.onFailure(i)
    expect(breaker.snapshot(1_000).state).toBe('closed')
    expect(breaker.tryAcquire(1_000)).toEqual({ allowed: true, probe: false, state: 'closed' })
    expect(breaker.wouldAllow(1_000)).toBe(true)
  })

  it('uses bucketed accounting across the whole rolling window', () => {
    const breaker = makeBreaker({ rollingWindowMs: 10_000, minimumThroughput: 100 })
    // 99 failures spread across the window at t=0..9999.
    for (let i = 0; i < 99; i++) breaker.onFailure(i * 100)
    expect(breaker.snapshot(9_900).requests).toBe(99)
    // The 100th failure at the window edge trips it.
    breaker.onFailure(9_900)
    expect(breaker.snapshot(9_900).state).toBe('open')
  })
})
