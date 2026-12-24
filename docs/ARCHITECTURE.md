# Architecture

## System overview

`llm-resilience` is a provider-independent LLM reliability layer with **two public layers**:

- **The reliable client (primary API)** — `createReliableClient({ deployments, policies })` orchestrates one `chat()` call through routing, retry budgets, circuit breakers, per-provider queues and cost tracking, with automatic failover. Three fetch-based adapters (OpenAI-compatible, Anthropic, Gemini) run on an injectable `Transport` interface.
- **Low-level building blocks** — `withRetry` (jittered backoff), `ManualCircuitBreaker` (closed/open/half-open state machine), `withTimeout`, `Router` (model → provider chain), `RateLimiter`/`Semaphore` — for composing custom pipelines (the v1 surface, still supported).

```mermaid
flowchart TB
    USER["client.chat(request, options)"] --> VALID["validate config + request"]

    subgraph LOOP["orchestrator attempt loop (spec: orchestrator.ts)"]
        direction TB
        ROUTE["Router<br/>weighted / latency-EMA / cost / fixed / round-robin<br/>+ exclusions (tried, breaker open, queue-saturated)"]
        GATES["retry gates:<br/>idempotency, retry budget, cost budget,<br/>deadline, backoff with jitter"]
        TICKET["CircuitBreaker ticket<br/>(admit / probe / cooldown)"]
        QUEUE["SemaphoreLimiter<br/>per-provider FIFO, priority, capacity"]
        ADAPT["adapter.execute → Transport<br/>(OpenAI / Anthropic / Gemini / custom)"]
        ROUTE --> GATES --> TICKET --> QUEUE --> ADAPT
    end

    VALID --> LOOP
    ADAPT -->|"retryable error"| ROUTE
    ADAPT -->|"success"| OUT["ChatResult<br/>text, usage, cost, routing explanation, attempts"]
    ADAPT -->|"non-retryable / budget exhausted"| FAIL["AllDeploymentsFailedError<br/>per-deployment failure metadata"]

    TELEMETRY["TelemetryEvents<br/>retry / fallback / cooldown / call-finished"] -.->|"via handlers"| USER
```

## Key flows

**Failover.** An attempt that fails pre-execution (queue overflow, aborted while queued) fails over immediately without touching the retry budget, idempotency gate, or backoff. Executed failures feed the retry gates; a non-retryable error aborts the call (the same request would fail identically everywhere), except user aborts and timeouts which surface their own error types. `fixed` routing pins the preferred deployment but still fails over to the next eligible one when the pinned deployment is unavailable (provider isolation).

**Abort safety.** A user `AbortSignal` propagates to every stage: the queue rejects queued calls (`RequestAbortedError: aborted while queued`), the attempt's `AbortController` is linked to the user signal, and `postJson` **races the transport call against the signal** — an injected transport that ignores the signal can never hold a call hostage. Attempt timeouts convert `RequestAbortedError` into a scoped `TimeoutError('request'|'queue'|'deadline')`.

**Determinism.** All time-dependent logic reads an injectable `TimeSource` (default: `Date.now` + native timers, which Vitest fake timers patch). The weighted router's RNG is either seeded (`routing.seed` → mulberry32) or `Math.random`. Breaker windows, queue timeouts, latency EMA and budget windows all go through the same source.

## Module boundaries

```mermaid
flowchart LR
    index[index.ts two-layer exports] --> v1["v1 building blocks:<br/>retry, circuit, timeout, router, concurrency, client"]
    index --> core["core/: orchestrator, router, breaker, queue,<br/>budget, retry, time, rng, events, errors, types"]
    core --> adapters["adapters/: openai, anthropic, gemini,<br/>http, transport, types"]
    v1 -.->|"independent; does not import core"| v1
    adapters --> coreerrors[core/errors]
```

Rules:

- The v1 modules never import `src/core/` — they stay a self-contained low-level surface.
- The core layer owns its own types (`core/types.ts`); adapters never import the orchestrator.
- All network I/O lives behind the `Transport` interface (`(request) => Promise<TransportResponse>`); `fetchTransport` is the default, tests inject scripted transports, and the adapters own request/response shaping for each provider dialect.
- Zero runtime dependencies; Node ≥ 20 (ESM).

## Budgets and cost

Cost is measured in **user-provided abstract units** (per-deployment `CostTable`), never hardcoded prices: `CostBudget` (spend per window) and `RetryBudget` (retry ratio per window) refuse work when exhausted, with snapshots for observability. A 429 with `Retry-After` is honored as the next delay hint (capped by the retry policy).
