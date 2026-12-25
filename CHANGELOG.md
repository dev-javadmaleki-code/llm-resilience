# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Property-based tests (fast-check, 6 invariants) for the circuit breaker
  state machine: never opens below minimumThroughput, sustained failures
  always open it, cooldown/half-open probe admission, probe success closes
  and failure re-opens, probe cap, and wouldAllow purity — driven by
  generated failure sequences over a fake clock.
- Contract tests (7 cases) for the public API surface: exports, config
  validation, retry/jitter/HTTP-classification/Retry-After helper
  contracts, structured error metadata.
- Runnable offline examples/ (quick-start: two deployments, scripted
  transport, 500 → failover to the backup with routing telemetry).

### Added

- Optional LangChain.js adapter (`llm-resilience/langchain` subpath export):
  `ReliableChatModel` extends `SimpleChatModel` from `@langchain/core` 1.x —
  every `invoke`/`batch` call runs through the reliable client (failover,
  breakers, queues, budgets), with message-role mapping, content-block
  flattening, abort-signal propagation and idempotency defaults.
  `@langchain/core` is an optional peer dependency; 9 adapter tests run
  against the real interfaces with scripted transports.

### Added

- `docs/` engineering documentation set: ARCHITECTURE (two-layer overview
  with Mermaid diagrams, failover/abort/determinism flows), DECISIONS
  (12-entry log), TESTING (254-case inventory), BENCHMARKS (measured),
  SECURITY (threat model), RESEARCH (retry storms, jitter, Retry-After,
  idempotency, EMA).
- `benchmarks/run.mjs` — tinybench suite over the public API with an
  in-memory transport: full chat round trip ≈ 248k ops/s (≈4.3 µs of
  reliability overhead per call), building blocks and pure functions
  measured separately; `npm run bench`.
- README: Mermaid architecture diagram and documentation index.

### Fixed

- `createReliableClient`, the full error taxonomy, breaker/queue/budget
  machinery and the provider adapters are now exported from the package root —
  the reliable client was previously unreachable through the public API (its
  8 test suites could not even import it), which is why 120 tests failed.
- Fixed routing now fails over to the next eligible deployment when the pinned
  one is unavailable (queue saturated, breaker open, attempt budget spent) —
  provider isolation instead of an immediate `AllDeploymentsFailedError`.
- `postJson` races the transport call against the abort signal: an injected
  transport that ignores the signal can no longer hold a call hostage (user
  aborts and attempt timeouts now always surface promptly).
- Removed unused imports (`AdapterResult`, `BudgetSnapshot`) and dead
  variables flagged by ESLint; snapshots test pins routing deterministically
  (the default weighted routing with `Math.random` made it flaky).

### Added

- 254 vitest cases green across all 15 suites (unit, integration, fake-timer
  driven failover flows); whole-tree coverage 93.9/87.3/96.1/94.9.
- Low-level exports renamed at the surface for clarity: the manual
  `canExecute`-style breaker is `ManualCircuitBreaker` and `withTimeout`'s
  error is `OperationTimeoutError` (the orchestrator-integrated `CircuitBreaker`
  and the retryable `TimeoutError` keep the canonical names).

## [0.1.0] — 2026-12-23

Initial release.

### Added

- Typed error taxonomy with stable codes and retryability flags
  (`ProviderError`, `ErrorCode`, `classifyHttpStatus`).
- Retries with exponential backoff, `full`/`equal`/`none` jitter strategies,
  custom retry predicates, injectable sleep and `AbortSignal` cancellation
  between attempts (`withRetry`, `RetryPolicy`).
- Circuit breaker state machine — closed/open/half-open with consecutive
  failure counting, failure filters, cooldowns, probe limits and an
  injectable clock (`CircuitBreaker`).
- Concurrency control: FIFO counting semaphore with `withLock` (`Semaphore`)
  and a token-bucket rate limiter with an injectable clock (`RateLimiter`).
- Timeouts with always-cleared timers, lazy function form and abort support
  (`withTimeout`, `TimeoutError`).
- Model routing with exact match, `'*'` named default route, constructor
  default providers and `RouterError` (`Router`, `LLMProvider`).
- `ResilientClient` failover pipeline: per-provider circuit breakers,
  semaphores and timeout budgets; health-aware failover across the provider
  chain; attempt telemetry on results and on thrown errors
  (`error.telemetry`); `AbortSignal` cancellation end to end.
- 134 offline tests (unit, integration, property-based) with enforced
  coverage thresholds; CI workflow (Node 20/22/24).
