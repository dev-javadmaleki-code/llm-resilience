import { describe, expect, it } from 'vitest'
import { CostBudget, RetryBudget, actualCostUnits, estimateCostUnits } from '../../src/index.js'
import type { TimeSource } from '../../src/index.js'

/** Manual clock: tests control time explicitly for window logic. */
const manualTime = (start: number): { time: TimeSource; set: (now: number) => void } => {
  let clock = start
  return {
    time: { now: () => clock, sleep: async () => {}, setTimeout: () => () => {} },
    set: (now) => (clock = now),
  }
}

describe('CostBudget', () => {
  it('admits spend that fits exactly and rejects spend that does not', () => {
    const { time } = manualTime(0)
    const budget = new CostBudget({ limitUnits: 100, windowMs: 10_000 }, time)
    expect(budget.canAfford(40)).toBe(true)
    budget.consume(60)
    // 60 + 40 = 100 fits exactly.
    expect(budget.canAfford(40)).toBe(true)
    expect(budget.canAfford(40.0001)).toBe(false)
    budget.consume(40)
    expect(budget.canAfford(0.001)).toBe(false)
    expect(budget.snapshot()).toMatchObject({ limitUnits: 100, spentUnits: 100 })
  })

  it('resets the allowance when the window rolls over', () => {
    const { time, set } = manualTime(10_000)
    const budget = new CostBudget({ limitUnits: 100, windowMs: 10_000 }, time)
    budget.consume(100)
    expect(budget.canAfford(1)).toBe(false)
    set(20_001)
    expect(budget.canAfford(50)).toBe(true)
    expect(budget.snapshot()).toMatchObject({ spentUnits: 0, windowStart: 20_000 })
  })

  it('uses fixed windows aligned to windowMs boundaries', () => {
    const { time } = manualTime(5_000)
    const budget = new CostBudget({ limitUnits: 10, windowMs: 1_000 }, time)
    expect(budget.snapshot().windowStart).toBe(5_000)
  })
})

describe('RetryBudget', () => {
  it('grants retries up to the cap, then refuses', () => {
    const { time } = manualTime(1_000)
    const budget = new RetryBudget({ maxRetries: 2, windowMs: 10_000 }, time)
    expect(budget.tryConsume()).toBe(true)
    expect(budget.tryConsume()).toBe(true)
    expect(budget.tryConsume()).toBe(false)
    expect(budget.tryConsume()).toBe(false)
    expect(budget.snapshot()).toMatchObject({ maxRetries: 2, used: 2 })
  })

  it('allows maxRetries=0 to disable retries entirely', () => {
    const { time } = manualTime(0)
    const budget = new RetryBudget({ maxRetries: 0, windowMs: 10_000 }, time)
    expect(budget.tryConsume()).toBe(false)
  })

  it('resets when the window rolls over', () => {
    const { time, set } = manualTime(0)
    const budget = new RetryBudget({ maxRetries: 1, windowMs: 10_000 }, time)
    expect(budget.tryConsume()).toBe(true)
    expect(budget.tryConsume()).toBe(false)
    set(10_500)
    expect(budget.tryConsume()).toBe(true)
    expect(budget.snapshot()).toMatchObject({ used: 1, windowStart: 10_000 })
  })
})

describe('cost math', () => {
  const table = {
    inputPerMillionTokens: 150,
    outputPerMillionTokens: 600,
    typicalInputTokens: 1_000,
    typicalOutputTokens: 2_000,
  }

  it('estimates cost from per-call token estimates, then typicals, then zero', () => {
    expect(estimateCostUnits(table, 1_000_000, 1_000_000)).toBeCloseTo(750, 6)
    expect(estimateCostUnits(table)).toBeCloseTo((1_000 / 1e6) * 150 + (2_000 / 1e6) * 600, 9)
    expect(
      estimateCostUnits({ ...table, typicalInputTokens: undefined, typicalOutputTokens: undefined })
    ).toBe(0)
  })

  it('computes actual cost from reported usage', () => {
    expect(actualCostUnits(table, { inputTokens: 2_000, outputTokens: 3_000 })).toBeCloseTo(
      (2_000 / 1e6) * 150 + (3_000 / 1e6) * 600,
      9
    )
    // Missing usage falls back to the typical estimates.
    expect(actualCostUnits(table, undefined)).toBeCloseTo(estimateCostUnits(table), 9)
    expect(actualCostUnits(table, {})).toBeCloseTo(estimateCostUnits(table), 9)
  })
})
