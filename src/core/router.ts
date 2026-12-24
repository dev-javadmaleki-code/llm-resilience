/**
 * Intelligent router.
 *
 * Chooses which deployment serves the next attempt. Five modes:
 *
 * - `weighted`    — random selection proportional to user-configured weights
 *   (via an injectable, optionally seeded RNG).
 * - `latency`     — picks the deployment with the lowest latency Exponential
 *   Moving Average. EMA update: `ema = ema_prev + alpha * (latency - ema_prev)`
 *   with `alpha` in (0, 1] (default 0.3); the first sample initializes the EMA.
 *   Only successful attempts feed the EMA (failed attempts would poison the
 *   signal with failure latency, not service latency). Ties break in
 *   configured order (deterministic).
 * - `cost`        — picks the deployment with the lowest estimated cost for a
 *   typical call, from **user-provided** cost tables in abstract units.
 *   Deployments without a cost table are ranked last (unknown cost). The
 *   library never hardcodes or verifies prices.
 * - `fixed`       — always the pinned deployment (deterministic, for tests).
 * - `round-robin` — rotates through deployments in configured order.
 *
 * Every selection returns a full {@link RoutingExplanation}: the chosen
 * deployment, a human-readable reason, and the per-candidate scores (weight,
 * EMA, cost, breaker state, eligibility) that produced the decision.
 */
import type {
  BreakerState,
  ResolvedDeployment,
  RoutingCandidateInfo,
  RoutingExplanation,
  RoutingMode,
  RoutingPolicy,
} from './types.js'
import { estimateCostUnits } from './budget.js'
import type { TimeSource } from './time.js'

export interface ResolvedRoutingPolicy {
  mode: RoutingMode
  latencyAlpha: number
  initialLatencyMs: number
  pinDeploymentId: string | null
}

export function resolveRoutingPolicy(
  deployments: readonly ResolvedDeployment[],
  policy: RoutingPolicy = {}
): ResolvedRoutingPolicy {
  return {
    mode: policy.mode ?? 'weighted',
    latencyAlpha: policy.latencyAlpha ?? 0.3,
    initialLatencyMs: policy.initialLatencyMs ?? 250,
    pinDeploymentId: policy.pinDeploymentId ?? deployments[0]?.id ?? null,
  }
}

export interface RouterDeps {
  deployments: readonly ResolvedDeployment[]
  policy: ResolvedRoutingPolicy
  rng: () => number
  time: TimeSource
  /** Current breaker state per deployment (for eligibility and explanations). */
  breakerState: (id: string) => BreakerState
}

export interface RouterSelection {
  deployment: ResolvedDeployment
  explanation: RoutingExplanation
}

export class Router {
  private readonly emaByDeployment = new Map<string, number>()
  private cursor = 0

  constructor(private readonly deps: RouterDeps) {}

  /** Feed a successful attempt's execution latency into the EMA tracker. */
  recordLatency(deploymentId: string, latencyMs: number): void {
    const previous = this.emaByDeployment.get(deploymentId)
    if (previous === undefined) {
      this.emaByDeployment.set(deploymentId, latencyMs)
      return
    }
    const alpha = this.deps.policy.latencyAlpha
    this.emaByDeployment.set(deploymentId, previous + alpha * (latencyMs - previous))
  }

  emaLatency(deploymentId: string): number | null {
    return this.emaByDeployment.get(deploymentId) ?? null
  }

  /**
   * Pick the next deployment. `exclude` maps deployment ids to the reason
   * they must not be used (already tried, queue overflow, cooldown...).
   * Returns `null` when no eligible candidate remains.
   */
  select(exclude: ReadonlyMap<string, string>, modeOverride?: RoutingMode): RouterSelection | null {
    const mode = modeOverride ?? this.deps.policy.mode
    const eligible = this.eligibleDeployments(exclude)
    if (eligible.length === 0) {
      return null
    }
    const picked = this.pick(eligible, mode, /* advance */ true)
    if (!picked) return null
    return {
      deployment: picked,
      explanation: {
        mode,
        selectedId: picked.id,
        reason: this.reasonFor(picked, mode, eligible),
        candidates: this.candidateInfos(exclude),
        at: this.deps.time.now(),
      },
    }
  }

  /**
   * Explain what the router would do **now** without consuming randomness or
   * advancing the round-robin cursor.
   */
  explain(exclude: ReadonlyMap<string, string>, modeOverride?: RoutingMode): RoutingExplanation {
    const mode = modeOverride ?? this.deps.policy.mode
    const eligible = this.eligibleDeployments(exclude)
    const candidates = this.candidateInfos(exclude)
    const at = this.deps.time.now()
    if (eligible.length === 0) {
      return {
        mode,
        selectedId: null,
        reason: this.noCandidateReason(exclude),
        candidates,
        at,
      }
    }
    // Weighted selection is random — predicting it would consume the RNG, so
    // explain the distribution instead of a specific pick. `fixed` reports
    // the pinned target when it is not currently eligible.
    const pick = mode === 'weighted' ? null : this.pick(eligible, mode, /* advance */ false)
    let reason: string
    if (pick !== null) {
      reason = this.reasonFor(pick, mode, eligible)
    } else if (mode === 'weighted') {
      reason = `weighted: random among eligible deployments (weights: ${eligible
        .map((d) => `${d.id}=${d.weight}`)
        .join(', ')})`
    } else {
      reason = `fixed: pinned deployment "${this.deps.policy.pinDeploymentId ?? '?'}" is not eligible`
    }
    return { mode, selectedId: pick?.id ?? null, reason, candidates, at }
  }

  private reasonFor(
    picked: ResolvedDeployment,
    mode: RoutingMode,
    eligible: readonly ResolvedDeployment[]
  ): string {
    switch (mode) {
      case 'weighted': {
        const total = this.totalWeight(eligible)
        return `weighted: selected "${picked.id}" (weight ${picked.weight} of total ${total})`
      }
      case 'latency': {
        const ema = this.emaLatency(picked.id) ?? this.deps.policy.initialLatencyMs
        return (
          `latency: selected "${picked.id}" with the lowest EMA latency ` +
          `(${Math.round(ema)}ms); alpha=${this.deps.policy.latencyAlpha}`
        )
      }
      case 'cost': {
        const cost = this.typicalCost(picked)
        const withoutTable = eligible.filter((d) => d.cost === null).length
        return (
          `cost: selected "${picked.id}" with the lowest estimated cost ` +
          `(${formatUnits(cost)} for a typical call)` +
          (withoutTable > 0
            ? `; ${withoutTable} deployment(s) without a cost table ranked last`
            : '')
        )
      }
      case 'fixed': {
        const pin = this.deps.policy.pinDeploymentId
        return picked.id === pin
          ? `fixed: pinned deployment "${picked.id}"`
          : `fixed: pinned deployment "${pin ?? '?'}" is not eligible, failed over to "${picked.id}"`
      }
      case 'round-robin':
        return `round-robin: selected "${picked.id}" (next cursor index ${this.cursor})`
    }
  }

  /** Pick per mode. `advance` controls round-robin cursor mutation. */
  private pick(
    eligible: readonly ResolvedDeployment[],
    mode: RoutingMode,
    advance: boolean
  ): ResolvedDeployment | null {
    switch (mode) {
      case 'weighted':
        return this.pickWeighted(eligible)
      case 'latency':
        return this.pickByScore(
          eligible,
          (d) => this.emaLatency(d.id) ?? this.deps.policy.initialLatencyMs
        )
      case 'cost':
        return this.pickByScore(eligible, (d) => {
          const cost = d.cost === null ? null : this.typicalCost(d)
          return cost === null ? Number.POSITIVE_INFINITY : cost
        })
      case 'fixed': {
        const pinned = eligible.find((d) => d.id === this.deps.policy.pinDeploymentId)
        if (pinned !== undefined) return pinned
        // Provider isolation: the pinned deployment is excluded (queue
        // saturated, breaker open, attempt budget spent), but unrelated
        // deployments can still serve the call — fail over in configured order.
        return eligible[0] ?? null
      }
      case 'round-robin': {
        const start = this.cursor % this.deps.deployments.length
        for (let step = 0; step < this.deps.deployments.length; step++) {
          const index = (start + step) % this.deps.deployments.length
          const deployment = this.deps.deployments[index]
          if (!deployment) continue
          if (eligible.includes(deployment)) {
            if (advance) this.cursor = (index + 1) % this.deps.deployments.length
            return deployment
          }
        }
        return null
      }
    }
  }

  private pickWeighted(eligible: readonly ResolvedDeployment[]): ResolvedDeployment | null {
    const total = this.totalWeight(eligible)
    if (total <= 0) {
      // All-zero weights degrade to uniform random selection.
      const index = Math.floor(this.deps.rng() * eligible.length)
      return eligible[index] ?? null
    }
    let threshold = this.deps.rng() * total
    for (const deployment of eligible) {
      threshold -= deployment.weight
      if (threshold < 0) return deployment
    }
    return eligible[eligible.length - 1] ?? null
  }

  /** Lowest score wins; ties break in configured order (deterministic). */
  private pickByScore(
    eligible: readonly ResolvedDeployment[],
    score: (deployment: ResolvedDeployment) => number
  ): ResolvedDeployment | null {
    let best: ResolvedDeployment | null = null
    let bestScore = Number.POSITIVE_INFINITY
    for (const deployment of eligible) {
      const value = score(deployment)
      if (best === null || value < bestScore) {
        bestScore = value
        best = deployment
      }
    }
    return best
  }

  private totalWeight(eligible: readonly ResolvedDeployment[]): number {
    return eligible.reduce((sum, deployment) => sum + deployment.weight, 0)
  }

  private typicalCost(deployment: ResolvedDeployment): number | null {
    if (deployment.cost === null) return null
    return estimateCostUnits(deployment.cost)
  }

  private eligibleDeployments(exclude: ReadonlyMap<string, string>): ResolvedDeployment[] {
    return this.deps.deployments.filter((deployment) => !exclude.has(deployment.id))
  }

  private candidateInfos(exclude: ReadonlyMap<string, string>): RoutingCandidateInfo[] {
    return this.deps.deployments.map((deployment) => {
      const excludedReason = exclude.get(deployment.id)
      return {
        id: deployment.id,
        provider: deployment.provider,
        weight: deployment.weight,
        emaLatencyMs: this.emaLatency(deployment.id),
        costUnits: this.typicalCost(deployment),
        breakerState: this.deps.breakerState(deployment.id),
        eligible: excludedReason === undefined,
        excludedReason,
      }
    })
  }

  private noCandidateReason(exclude: ReadonlyMap<string, string>): string {
    if (exclude.size === 0) return 'no deployments configured'
    const reasons = [...exclude.entries()].map(([id, reason]) => `"${id}": ${reason}`).join(', ')
    return `no eligible deployment remains (excluded — ${reasons})`
  }
}

function formatUnits(units: number | null): string {
  return units === null ? 'unknown' : `${round(units, 4)} units`
}

function round(value: number, decimals: number): number {
  const factor = Math.pow(10, decimals)
  return Math.round(value * factor) / factor
}
