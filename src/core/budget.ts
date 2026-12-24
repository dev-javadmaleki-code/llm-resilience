/**
 * Budgets: admission-time cost control and retry-storm prevention.
 *
 * Both budgets use fixed windows (`windowStart = floor(now / windowMs)`):
 * a window's allowance is independent of when inside the window it is
 * consumed, which is deterministic to test and simple to reason about.
 *
 * - `CostBudget` gates **admission**: before the first attempt, the call's
 *   *estimated* cost (user-provided cost tables, abstract units) must fit
 *   the remaining allowance. Consumption on success uses actual token usage
 *   when the provider reports it. A single in-flight call that overshoots
 *   its estimate is never killed mid-flight — the budget is admission
 *   control, not a hard spend guarantee (documented in README).
 *
 * - `RetryBudget` caps the number of **retries** (attempts after the first)
 *   per window across all calls. Combined with `maxAttempts` this prevents
 *   retry multiplication: N deployments x M attempts can otherwise turn one
 *   upstream incident into a retry storm.
 */
import type { ChatUsage, CostTable } from './types.js'
import type { TimeSource } from './time.js'

export class CostBudget {
  private windowStart = -1
  private spentUnits = 0

  constructor(
    private readonly config: { limitUnits: number; windowMs: number },
    private readonly time: TimeSource
  ) {}

  private ensureWindow(now: number): void {
    const start = Math.floor(now / this.config.windowMs) * this.config.windowMs
    if (start !== this.windowStart) {
      this.windowStart = start
      this.spentUnits = 0
    }
  }

  /** Would spending `units` now stay within the window's limit? */
  canAfford(units: number, now = this.time.now()): boolean {
    this.ensureWindow(now)
    return this.spentUnits + units <= this.config.limitUnits
  }

  /** Record actual spend. Callers should have passed `canAfford` earlier. */
  consume(units: number, now = this.time.now()): void {
    this.ensureWindow(now)
    this.spentUnits += units
  }

  snapshot(now = this.time.now()): {
    windowStart: number
    windowMs: number
    limitUnits: number
    spentUnits: number
  } {
    this.ensureWindow(now)
    return {
      windowStart: this.windowStart,
      windowMs: this.config.windowMs,
      limitUnits: this.config.limitUnits,
      spentUnits: this.spentUnits,
    }
  }
}

export class RetryBudget {
  private windowStart = -1
  private used = 0

  constructor(
    private readonly config: { maxRetries: number; windowMs: number },
    private readonly time: TimeSource
  ) {}

  /**
   * Try to reserve one retry. Resolves to `false` (without consuming) when
   * the window's allowance is exhausted — the orchestrator then stops
   * retrying instead of amplifying load.
   */
  tryConsume(now = this.time.now()): boolean {
    const start = Math.floor(now / this.config.windowMs) * this.config.windowMs
    if (start !== this.windowStart) {
      this.windowStart = start
      this.used = 0
    }
    if (this.used >= this.config.maxRetries) return false
    this.used++
    return true
  }

  snapshot(now = this.time.now()): {
    windowStart: number
    windowMs: number
    maxRetries: number
    used: number
  } {
    const start = Math.floor(now / this.config.windowMs) * this.config.windowMs
    if (start !== this.windowStart) {
      return {
        windowStart: start,
        windowMs: this.config.windowMs,
        maxRetries: this.config.maxRetries,
        used: 0,
      }
    }
    return {
      windowStart: this.windowStart,
      windowMs: this.config.windowMs,
      maxRetries: this.config.maxRetries,
      used: this.used,
    }
  }
}

/**
 * Estimated cost units for one call on a deployment, in the user's chosen
 * abstract unit. Falls back to the table's `typical*Tokens`, then to zero.
 */
export function estimateCostUnits(
  cost: CostTable,
  estimatedInputTokens?: number,
  estimatedOutputTokens?: number
): number {
  const input = estimatedInputTokens ?? cost.typicalInputTokens ?? 0
  const output = estimatedOutputTokens ?? cost.typicalOutputTokens ?? 0
  return (
    (input / 1_000_000) * cost.inputPerMillionTokens +
    (output / 1_000_000) * cost.outputPerMillionTokens
  )
}

/** Actual cost units from reported usage (falls back to typical estimates). */
export function actualCostUnits(cost: CostTable, usage: ChatUsage | undefined): number {
  const input = usage?.inputTokens ?? cost.typicalInputTokens ?? 0
  const output = usage?.outputTokens ?? cost.typicalOutputTokens ?? 0
  return (
    (input / 1_000_000) * cost.inputPerMillionTokens +
    (output / 1_000_000) * cost.outputPerMillionTokens
  )
}
