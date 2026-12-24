# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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
