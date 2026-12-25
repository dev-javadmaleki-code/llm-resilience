/**
 * Property-based tests for the circuit breaker state machine (fast-check).
 *
 * Generated failure/success sequences are replayed against a deterministic
 * fake clock, verifying the invariants the router depends on:
 * - the breaker never opens below `minimumThroughput` in the window;
 * - sustained failure above the rate threshold always opens it;
 * - an open breaker denies everything until the cooldown elapses, then
 *   admits at most `halfOpenMaxConcurrentProbes` probes;
 * - a probe success closes the breaker, a probe failure re-opens it;
 * - `wouldAllow` never mutates state.
 */
import { describe, expect, it } from 'vitest'
import * as fc from 'fast-check'

import { CircuitBreaker, type BreakerOptions } from '../../src/index.js'

/** Deterministic controllable clock (sleep/timers are never used here). */
class FakeClock {
  nowMs = 0

  readonly time = {
    now: () => this.nowMs,
    sleep: async () => {},
    setTimeout: (callback: () => void) => {
      callback()
      return () => {}
    },
  }

  advance(ms: number): void {
    this.nowMs += ms
  }
}

function breakerOptions(clock: FakeClock, overrides: Partial<BreakerOptions> = {}): BreakerOptions {
  return {
    failureRateThreshold: 0.5,
    minimumThroughput: 4,
    rollingWindowMs: 10_000,
    recoveryTimeoutMs: 5_000,
    halfOpenMaxConcurrentProbes: 2,
    time: clock.time,
    ...overrides,
  }
}

/** Replay one outcome per millisecond step. */
function replay(breaker: CircuitBreaker, clock: FakeClock, outcomes: boolean[]): void {
  for (const failed of outcomes) {
    breaker.tryAcquire()
    if (failed) breaker.onFailure()
    else breaker.onSuccess()
    clock.advance(1)
  }
}

describe('property: circuit breaker invariants', () => {
  it('never opens while window throughput stays below minimumThroughput', () => {
    fc.assert(
      fc.property(
        fc.record({
          outcomes: fc.array(fc.boolean(), { maxLength: 3 }),
          threshold: fc.constant(0.0001), // effectively "any failure opens"
        }),
        ({ outcomes, threshold }) => {
          const clock = new FakeClock()
          const breaker = new CircuitBreaker(
            'under-throughput',
            breakerOptions(clock, {
              failureRateThreshold: threshold,
              minimumThroughput: 4,
            })
          )
          replay(breaker, clock, outcomes)
          const ticket = breaker.tryAcquire()
          expect(ticket.allowed).toBe(true)
          expect(ticket.state).toBe('closed')
          return true
        }
      ),
      { numRuns: 150 }
    )
  })

  it('sustained failures above minimumThroughput always open the breaker', () => {
    fc.assert(
      fc.property(
        fc.record({
          failures: fc.integer({ min: 4, max: 25 }),
          threshold: fc.double({ min: 0.01, max: 0.99, noNaN: true }),
        }),
        ({ failures, threshold }) => {
          const clock = new FakeClock()
          const breaker = new CircuitBreaker(
            'all-fail',
            breakerOptions(clock, {
              failureRateThreshold: threshold,
              minimumThroughput: 4,
            })
          )
          replay(
            breaker,
            clock,
            Array.from({ length: failures }, () => true)
          )
          const ticket = breaker.tryAcquire()
          expect(ticket.state).toBe('open')
          expect(ticket.allowed).toBe(false)
          return true
        }
      ),
      { numRuns: 100 }
    )
  })

  it('an open breaker denies until cooldown, then admits a half-open probe', () => {
    fc.assert(
      fc.property(
        // comfortably larger than the ~4ms it takes to open the breaker
        fc.integer({ min: 100, max: 60_000 }),
        (recovery) => {
          const clock = new FakeClock()
          const breaker = new CircuitBreaker(
            'cooldown',
            breakerOptions(clock, {
              recoveryTimeoutMs: recovery,
            })
          )
          replay(breaker, clock, [true, true, true, true]) // opens (rate 100%)
          // still before the cooldown → denied, state stays open
          clock.advance(1)
          const denied = breaker.tryAcquire()
          expect(denied.state).toBe('open')
          expect(denied.allowed).toBe(false)
          // cooldown elapsed (all advances are relative, never rewinding)
          // → admitted as a half-open probe
          clock.advance(recovery)
          const probe = breaker.tryAcquire()
          expect(probe.allowed).toBe(true)
          expect(probe.probe).toBe(true)
          expect(probe.state).toBe('half-open')
          return true
        }
      ),
      { numRuns: 100 }
    )
  })

  it('probe success closes the breaker; probe failure re-opens it', () => {
    fc.assert(
      fc.property(
        fc.record({
          failures: fc.integer({ min: 4, max: 12 }),
          probeFails: fc.boolean(),
        }),
        ({ failures, probeFails }) => {
          const clock = new FakeClock()
          const breaker = new CircuitBreaker(
            'probe',
            breakerOptions(clock, {
              recoveryTimeoutMs: 5_000,
            })
          )
          replay(
            breaker,
            clock,
            Array.from({ length: failures }, () => true)
          )
          clock.advance(5_000)
          expect(breaker.tryAcquire().probe).toBe(true)
          if (probeFails) {
            breaker.onFailure()
            // re-opened with a fresh cooldown
            expect(breaker.tryAcquire().allowed).toBe(false)
          } else {
            breaker.onSuccess()
            // closed again: traffic flows without a probe flag
            const ticket = breaker.tryAcquire()
            expect(ticket.allowed).toBe(true)
            expect(ticket.probe).toBe(false)
          }
          return true
        }
      ),
      { numRuns: 100 }
    )
  })

  it('half-open admits at most halfOpenMaxConcurrentProbes', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), (probes) => {
        const clock = new FakeClock()
        const breaker = new CircuitBreaker(
          'probes',
          breakerOptions(clock, {
            halfOpenMaxConcurrentProbes: probes,
          })
        )
        replay(breaker, clock, [true, true, true, true])
        clock.advance(5_000)
        let admitted = 0
        for (let i = 0; i < probes + 3; i++) {
          if (breaker.tryAcquire().allowed) admitted++
        }
        expect(admitted).toBe(probes)
        return true
      }),
      { numRuns: 60 }
    )
  })

  it('wouldAllow never mutates the state machine', () => {
    fc.assert(
      fc.property(fc.array(fc.boolean(), { minLength: 0, maxLength: 10 }), (outcomes) => {
        const clock = new FakeClock()
        const breaker = new CircuitBreaker('peek', breakerOptions(clock))
        replay(breaker, clock, outcomes)
        // peek repeatedly
        const first = breaker.wouldAllow()
        for (let i = 0; i < 5; i++) breaker.wouldAllow()
        const ticket = breaker.tryAcquire()
        expect(ticket.allowed).toBe(first)
        return true
      }),
      { numRuns: 120 }
    )
  })
})
