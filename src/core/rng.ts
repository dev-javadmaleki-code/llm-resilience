/**
 * Deterministic PRNG (mulberry32).
 *
 * Used for weighted routing and for jitter. When the caller supplies a seed,
 * both become fully reproducible — a requirement for deterministic tests and
 * reproducible incident analysis. The default RNG is `Math.random`.
 */

/** Build a seeded uniform RNG in [0, 1). */
export function createRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
