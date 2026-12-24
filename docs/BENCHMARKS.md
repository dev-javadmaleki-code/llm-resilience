# Benchmarks

## Environment

| Item    | Value                                                                                                                                                                                                                                                                |
| ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Runtime | Node.js v24.23.0 (development/CI container)                                                                                                                                                                                                                          |
| OS      | Linux (GitHub-hosted-class container)                                                                                                                                                                                                                                |
| Date    | 2026-12-24                                                                                                                                                                                                                                                           |
| Engine  | tinybench (warm-up 10 iterations, 500 ms measurement window per task)                                                                                                                                                                                                |
| Setup   | All benchmarks call the public API from `dist/index.js`. The full-pipeline task uses an in-memory OpenAI-shaped transport (zero I/O), so the numbers isolate the reliability machinery: routing, breaker bookkeeping, queue admission, budget accounting, telemetry. |

Reproduce:

```bash
npm install
npm run build
npm run bench
```

## Results (measured 2026-12-24)

| Benchmark                                                     |    ops/sec | avg (ms) | p99 (ms) |
| ------------------------------------------------------------- | ---------: | -------: | -------: |
| createReliableClient chat round trip (in-memory transport)    |    247,631 |   0.0043 |   0.0078 |
| withRetry pass-through (no failures)                          |  3,485,167 |   0.0003 |   0.0006 |
| ManualCircuitBreaker canExecute + recordSuccess (closed loop) | 10,206,909 |   0.0001 |   0.0001 |
| SemaphoreLimiter.run uncontended (concurrency 1)              |  2,669,264 |   0.0004 |   0.0008 |
| computeBackoffDelay (pure, attempt 5)                         | 24,466,818 |       ~0 |   0.0001 |
| applyJitter full (pure)                                       | 22,251,409 |       ~0 |   0.0001 |
| classifyHttpStatus (pure, mixed statuses)                     | 26,667,867 |       ~0 |   0.0001 |

## Reading the numbers

- **The full reliable-client round trip costs ~4.3 µs** with an instant transport — routing, breaker admission, queue bookkeeping, JSON parsing and budget accounting included. Against any real provider call (tens to thousands of milliseconds), the reliability layer's overhead is below one thousandth of the latency budget; you pay for the provider, not the protection.
- **withRetry's pass-through overhead is ~0.3 µs** — the wrapper is effectively free when nothing fails.
- **Pure functions are nanosecond-scale**: backoff math, jitter and status classification are branches and arithmetic, no allocation on the hot path.
- What is _not_ benchmarked here deliberately: real network calls, retry storms with real sleeps, and multi-deployment failover chains under load — those are covered by the fake-timer integration suite (`tests/integration/failover.test.ts`) which asserts _correctness_ of timing behavior (backoff intervals, Retry-After handling, deadline accounting) without wall-clock dependence.
