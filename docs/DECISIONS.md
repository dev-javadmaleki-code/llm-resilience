# Engineering decisions

Numbered log of significant design decisions, newest last.

## D1 — Zero runtime dependencies

**Decision.** The package ships no runtime dependencies and no peer dependencies; everything (RNG, backoff math, event emitter) is implemented in-tree.

**Why.** A reliability layer must not become a supply-chain liability; it is a leaf of the dependency graph, not a hub.

## D2 — Injectable `Transport` as the only network seam

**Decision.** Adapters never call `fetch` directly; they call a `Transport` (`(request) => Promise<TransportResponse>`). `fetchTransport` is the default; tests and benchmarks inject scripted/in-memory transports.

**Why.** One seam gives offline tests, deterministic failure injection (429 with Retry-After, 5xx storms, network errors), and benchmark isolation in one mechanism.

## D3 — Two-layer public API: orchestrator + building blocks

**Decision.** The primary API is `createReliableClient({ deployments, policies })`; the low-level v1 blocks (`withRetry`, `ManualCircuitBreaker`, `withTimeout`, `Router`, `RateLimiter`, `Semaphore`) remain exported for custom pipelines. The two colliding v1 names are exported as `ManualCircuitBreaker` and `OperationTimeoutError` — the orchestrator-integrated `CircuitBreaker` and the retryable `TimeoutError` keep the canonical names.

**Why.** The orchestrator is the recommended path (one declaration, every policy composed correctly); the blocks remain useful for callers embedding pieces. Renaming the v1 pair (instead of the core pair) keeps the taxonomy thrown by `createReliableClient` complete and coherent at the package surface.

## D4 — Pre-execution failures fail over without consuming budgets

**Decision.** Errors raised before the provider was contacted (queue overflow, abort while queued) trigger immediate failover to the next deployment without the idempotency gate, retry budget, or backoff delay.

**Why.** Nothing was sent to the provider — charging those budgets would double-punish a saturated provider and delay recovery.

## D5 — `fixed` routing still fails over (provider isolation)

**Decision.** When the pinned deployment is ineligible (queue saturated, breaker open, attempt budget spent), fixed routing falls over to the next eligible deployment in configured order, and the routing explanation says so explicitly.

**Why.** A pinned-but-saturated provider must not block unrelated providers — availability of the _call_ outranks the preference for a _deployment_.

## D6 — Race the transport against the abort signal

**Decision.** `postJson` settles as soon as the signal fires (rejecting `RequestAbortedError`), even if the transport promise itself never settles; the abandoned transport call is left to resolve detached.

**Why.** Transports are user-injectable (D2) and may ignore the signal — a fetch wrapper or mock that never settles must not hold the caller hostage. User aborts and attempt timeouts now always surface promptly. This is one place where the library chooses the caller's interest over the abandoned promise's lifetime.

## D7 — One `TimeSource`, patchable by fake timers

**Decision.** Every time-dependent path (breaker windows, queue timeouts, backoff sleeps, latency EMA timestamps, budget windows) reads an injectable `TimeSource`; the default is `Date.now` + native `setTimeout`, which Vitest fake timers patch directly.

**Why.** Tests drive backoff sleeps and cooldowns deterministically by advancing the fake clock — no real waiting, no test-only production branches ("the default production time source is what gets patched").

## D8 — Seeded RNG for routing, optional

**Decision.** `routing.seed` (when set) seeds a mulberry32 PRNG for weighted selection; the default is `Math.random`.

**Why.** Reproducible routing for tests and replayable incidents; honest non-determinism by default. Tests that depend on the pick pin routing explicitly instead of relying on luck.

## D9 — Cost in user-provided abstract units

**Decision.** `CostBudget`/`RetryBudget` work in abstract units from per-deployment user-provided `CostTable`s; the library never hardcodes or verifies prices.

**Why.** Provider pricing changes faster than libraries, and "units" let callers express non-monetary budgets (tokens, credits, abstract cost). The library enforces the _policy_; the caller owns the _numbers_.

## D10 — Non-retryable errors abort the call

**Decision.** An executed non-retryable failure (4xx client error, protocol error) ends the call rather than failing over.

**Why.** The same request would fail identically on every deployment; failing over would only multiply the damage. Queue aborts and user aborts are `RequestAbortedError` (non-retryable but user-owned), timeouts are retryable `TimeoutError` with an explicit scope (`request` / `queue` / `deadline`).

## D11 — Only successful attempts feed the latency EMA

**Decision.** `latency` routing mode updates the exponential moving average only from successful attempt durations (`ema = ema + α·(latency − ema)`, α default 0.3).

**Why.** Failure latency measures the failure mode, not service latency; feeding it would poison the router's health signal.

## D12 — Telemetry as lifecycle events, not return-value baggage

**Decision.** Retry/fallback/cooldown/call-finished events go to optional handlers (`policies.telemetry`); the call result stays a clean `ChatResult` (text, usage, cost, routing explanation, attempts).

**Why.** Callers wanting observability subscribe once; callers wanting a simple call pay nothing.
