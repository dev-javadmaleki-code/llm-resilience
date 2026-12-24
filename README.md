# llm-resilience

**Provider-independent LLM reliability layer: routing, retries, circuit breakers, concurrency limits and failover.**

[![CI](https://github.com/dev-javadmaleki-code/llm-resilience/actions/workflows/ci.yml/badge.svg)](https://github.com/dev-javadmaleki-code/llm-resilience/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> Part of the [ai-engineering-portfolio](https://github.com/dev-javadmaleki-code/ai-engineering-portfolio) collection.

`llm-resilience` wraps any LLM provider (OpenAI, Anthropic, Gemini, an OpenAI-compatible gateway, or your own test doubles) in one failover pipeline: model routing, exponential-backoff retries with jitter, per-provider circuit breakers, bounded concurrency, request timeouts and `AbortSignal` cancellation. Every call returns its full attempt telemetry, so you can see exactly which provider answered, how many attempts it took and why each failure happened.

- **Zero runtime dependencies** — pure TypeScript on native Node.js APIs.
- **Provider-independent** — providers are a one-method interface you adapt from any SDK.
- **Health-aware failover** — a provider that keeps failing gets its circuit opened instead of another retry storm.
- **Typed error taxonomy** — every failure carries a stable `ErrorCode` plus a `retryable` flag; decisions are data, not string matching.
- **Cancellation-safe** — `AbortSignal` support end to end: before attempts, between attempts and while awaiting a provider.
- **Observable by default** — `telemetry: Attempt[]` on every result and on every thrown error.

## Table of contents

1. [The engineering problem](#the-engineering-problem)
2. [Features](#features)
3. [Installation](#installation)
4. [Quick start](#quick-start)
5. [Architecture](#architecture)
6. [Public API](#public-api)
7. [Design decisions](#design-decisions)
8. [Testing strategy](#testing-strategy)
9. [Coverage results](#coverage-results)
10. [Integrating real SDKs](#integrating-real-sdks)
11. [Roadmap](#roadmap)
12. [Contributing](#contributing)
13. [License](#license)

## The engineering problem

LLM APIs are flaky in specific, predictable ways:

- **429 rate limits** hit the moment you parallelize a batch job.
- **Timeouts** arrive as hangs, not errors — a stuck connection blocks a worker indefinitely.
- **Overload** (5xx, `overloaded_error`) comes in bursts that outlast your retry window.
- Every provider has _different_ error shapes for the same failure class.

The naive fixes make it worse. Retrying immediately amplifies load exactly when the provider is asking you to back off — a retry storm. Retrying a malformed request wastes budget on a failure that can never succeed. And "failover" without health awareness sends your traffic right back to the provider that just failed, because a fixed provider list has no memory of failures.

What production traffic needs is a **pipeline** that treats these failure classes differently: retry transient errors with respect (backoff + jitter), stop hammering an unhealthy provider (circuit breaker), cap how hard you hit any one provider (concurrency limits + rate limits), and fall over to the next provider in the chain when a provider is exhausted — while surfacing every decision as data (`telemetry`) instead of logs you grep after the incident.

`llm-resilience` implements that pipeline in roughly 1,200 lines of dependency-free TypeScript.

## Features

| Capability                                                                    | Where                                                                  |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| One reliable chat call: routing, retries, breakers, queues, budgets, failover | `createReliableClient`                                                 |
| Fetch adapters for OpenAI-compatible / Anthropic / Gemini                     | `createOpenAIAdapter`, `createAnthropicAdapter`, `createGeminiAdapter` |
| Model → provider-chain routing with wildcard fallback                         | `Router`                                                               |
| Exponential backoff, jitter, custom retry predicates                          | `withRetry`, `RetryPolicy`                                             |
| Per-provider circuit breakers (closed/open/half-open)                         | `CircuitBreaker`                                                       |
| FIFO counting semaphore + token-bucket rate limiter                           | `Semaphore`, `RateLimiter`                                             |
| Timeouts with always-cleared timers                                           | `withTimeout`, `TimeoutError`                                          |
| Health-aware failover across the provider chain                               | `ResilientClient`                                                      |
| Attempt telemetry on results and errors                                       | `Attempt`, `error.telemetry`                                           |
| HTTP status → error code classification                                       | `classifyHttpStatus`, `ProviderError`                                  |
| `AbortSignal` cancellation at every stage                                     | `withRetry`, `withTimeout`, `ResilientClient`                          |

## Installation

```bash
npm install llm-resilience
```

Requirements: Node.js >= 20 (ESM). There are no runtime dependencies and no peer dependencies.

## Quick start

A runnable example with fake providers that demonstrates the two core behaviors — retry on rate limit, failover when retries are exhausted. Save it as `demo.mjs` (with the package installed, or run it in this repo after `npm run build` by importing from `./dist/index.js`):

```js
import { ProviderError, ResilientClient, Router } from 'llm-resilience'

// Fake provider A: rate-limited on the first two calls, then healthy.
let callsToA = 0
const providerA = {
  name: 'provider-a',
  async complete(req) {
    callsToA++
    if (callsToA <= 2) throw ProviderError.rateLimit('429 too many requests')
    return {
      text: 'answer from A',
      provider: 'provider-a',
      model: req.model,
      usage: { inputTokens: 12, outputTokens: 8 },
      latencyMs: 40,
    }
  },
}

// Fake provider B: always healthy — the failover target.
const providerB = {
  name: 'provider-b',
  async complete(req) {
    return {
      text: 'answer from B',
      provider: 'provider-b',
      model: req.model,
      usage: { inputTokens: 12, outputTokens: 8 },
      latencyMs: 25,
    }
  },
}

const client = new ResilientClient({
  router: new Router([
    { model: 'gpt-4o', providers: [providerA, providerB] },
    { model: '*', providers: [providerB] }, // named default for unknown models
  ]),
  retry: { maxAttempts: 3, initialDelayMs: 100 },
  breakerDefaults: { failureThreshold: 5, cooldownMs: 10_000 },
  concurrencyDefault: 4,
  defaultTimeoutMs: 30_000,
})

const request = {
  model: 'gpt-4o',
  messages: [{ role: 'user', content: 'ping' }],
}

// 1) Retry absorbs a transient rate limit — A answers on its 3rd attempt.
const first = await client.complete(request)
console.log(first.text) // "answer from A"
console.log(first.telemetry.map((t) => `${t.provider}#${t.attempt} ok=${t.ok}`))
// ["provider-a#1 ok=false", "provider-a#2 ok=false", "provider-a#3 ok=true"]

// 2) When A is exhausted (or its breaker opens), B takes over.
callsToA = 0
const flakyA = {
  ...providerA,
  async complete(req) {
    throw ProviderError.rateLimit('429 too many requests')
  },
}
const failingClient = new ResilientClient({
  router: new Router([{ model: 'gpt-4o', providers: [flakyA, providerB] }]),
  retry: { maxAttempts: 2, initialDelayMs: 10 },
})
const second = await failingClient.complete(request)
console.log(second.text) // "answer from B"
console.log(second.telemetry.map((t) => `${t.provider}#${t.attempt} ok=${t.ok}`))
// ["flaky#1 ok=false", "flaky#2 ok=false", "provider-b#1 ok=true"]
```

## Architecture

Two layers: the primary `createReliableClient` orchestrator, and the low-level blocks it composes (which stay individually exported).

```mermaid
flowchart TB
    CHAT["client.chat(request, { signal })"] --> VAL["validate"]
    VAL --> ROUTE["Router<br/>weighted / latency-EMA / cost / fixed / round-robin<br/>+ exclusions (tried, breaker, queue)"]
    GATES["retry gates:<br/>idempotency, retry budget, cost budget, deadline, backoff+jitter"] --> TICKET["CircuitBreaker<br/>admit / probe / cooldown"]
    TICKET --> QUEUE["SemaphoreLimiter<br/>per-provider FIFO + priority"]
    QUEUE --> ADAPT["adapter (OpenAI / Anthropic / Gemini)<br/>→ injectable Transport"]
    ROUTE --> GATES
    ADAPT -->|"retryable"| ROUTE
    ADAPT -->|"success"| RESULT["ChatResult<br/>text, usage, cost, routing, attempts"]
    ADAPT -->|"non-retryable / exhausted"| FAILED["AllDeploymentsFailedError<br/>per-deployment failures"]
    EVENTS["telemetry events<br/>retry / fallback / cooldown / finished"] -.-> HANDLERS["optional handlers"]
    ADAPT -.-> EVENTS
```

The same flow as an ASCII sketch (the v1 `ResilientClient` pipeline — the blocks underneath remain exported):

```
complete(req, { signal })
        |
        v
  +-----------+
  |   Router  |  model -> [provider A, provider B, ...]
  +-----------+
        |
        v
  for each provider in the chain (failover order)
        |
        v
  +------------------+  open / probes exhausted
  | CircuitBreaker   |---------------------------+
  | canExecute() ?   |                           |
  +------------------+                           |
        | closed / probe admitted                |
        v                                        v
  +------------------+                     record attempt
  |    Semaphore     |  bound concurrency  { attempt: 0,
  |    withLock      |  per provider        errorCode: 'overloaded' }
  +------------------+                           |
        |                                        |
        v                                        |
  +------------------+  budget covers ALL        |
  |   withTimeout    |  retries of this          |
  |   (default or    |  provider                 |
  |  req.timeoutMs)  |                           |
  +------------------+                           |
        |                                        |
        v                                        |
  +------------------+   backoff + jitter,       |
  |    withRetry     |   retryIf(predicate),     |
  |  provider.com..  |   signal-aware            |
  +------------------+                           |
        |                                        |
   success                                        |
        |                                        v
        v                                  failover to
  recordSuccess()                          next provider
  return response
  + telemetry

  terminal outcomes (no failover):
    invalid_request  -> caller bug, throw immediately
    canceled         -> caller intent, throw immediately
    chain exhausted  -> throw last error, error.telemetry attached
```

Module map:

| Module               | Responsibility                                                          |
| -------------------- | ----------------------------------------------------------------------- |
| `src/types.ts`       | Request/response/attempt types, `ProviderError` taxonomy, HTTP mapping. |
| `src/retry.ts`       | Exponential backoff, jitter strategies, injectable sleep, abort checks. |
| `src/circuit.ts`     | Circuit breaker state machine with injectable clock.                    |
| `src/concurrency.ts` | FIFO semaphore and token-bucket rate limiter.                           |
| `src/timeout.ts`     | Timer racing with always-cleared timers and abort support.              |
| `src/router.ts`      | Model → provider chain resolution (exact, wildcard, defaults).          |
| `src/client.ts`      | The failover pipeline composition and attempt telemetry.                |
| `src/index.ts`       | Public exports.                                                         |

## Public API

### Core types

```ts
interface LLMRequest {
  model: string
  messages: { role: string; content: string }[]
  maxTokens?: number
  temperature?: number
  timeoutMs?: number // per-request timeout override
}

interface LLMResponse {
  text: string
  provider: string
  model: string
  usage: { inputTokens: number; outputTokens: number }
  latencyMs: number
}

interface Attempt {
  provider: string // which provider was tried
  attempt: number // 1-based; 0 = breaker-open, no request made
  latencyMs: number
  ok: boolean
  errorCode?: ErrorCode // present when ok is false
  error?: string // present when ok is false
}
```

### Error taxonomy

```ts
type ErrorCode =
  | 'rate_limit'
  | 'timeout'
  | 'overloaded'
  | 'network'
  | 'server'
  | 'invalid_request'
  | 'canceled'
  | 'unknown'

class ProviderError extends Error {
  readonly code: ErrorCode
  readonly retryable: boolean
  readonly cause?: unknown
  constructor(message: string, code: ErrorCode, retryable: boolean, cause?: unknown)

  static rateLimit(message?: string): ProviderError // retryable
  static timeout(message?: string): ProviderError // NOT retryable
  static overloaded(message?: string): ProviderError // retryable
  static network(message?: string): ProviderError // retryable
  static server(message?: string): ProviderError // retryable
  static invalidRequest(message?: string): ProviderError // NOT retryable
  static canceled(message?: string): ProviderError // NOT retryable
}

function classifyHttpStatus(status: number): ErrorCode
// 429 -> rate_limit; 408 -> timeout; 400/409/413/422 -> invalid_request;
// 5xx -> server; everything else -> unknown
```

### Retry

```ts
interface RetryPolicy {
  maxAttempts?: number // default 3 (total attempts, including the first)
  initialDelayMs?: number // default 200
  maxDelayMs?: number // default 5000
  backoffMultiplier?: number // default 2
  jitter?: 'full' | 'none' | 'equal' // default 'full'
  retryIf?: (err: unknown) => boolean // default: unknown errors + retryable ProviderErrors
}

async function withRetry<T>(
  fn: () => Promise<T>,
  policy?: RetryPolicy,
  opts?: {
    onRetry?: (err: unknown, nextDelayMs: number, attempt: number) => void
    signal?: AbortSignal
    sleep?: (ms: number) => Promise<void> // injectable for tests
  }
): Promise<T>
```

Delay after the failure of attempt _n_ is `min(initialDelayMs * backoffMultiplier^(n-1), maxDelayMs)`, then jittered: `full` → uniform `[0, delay)`, `equal` → uniform `[delay/2, delay)`, `none` → exact. When attempts are exhausted, the **last** error is rethrown unchanged. A non-retryable error throws immediately. An aborted `signal` (checked before the first attempt and between attempts) throws `ProviderError.canceled()`.

### Circuit breaker

```ts
new CircuitBreaker({
  failureThreshold?: number // default 5, consecutive counted failures to open
  cooldownMs?: number // default 10000
  halfOpenMax?: number // default 1, concurrent probes while half-open
  failureFilter?: (err: unknown) => boolean // default: count every failure
  now?: () => number // injectable clock, default Date.now
})

breaker.canExecute(): boolean
breaker.recordSuccess(): void
breaker.recordFailure(err?: unknown): void
breaker.state: 'closed' | 'open' | 'half-open'
breaker.metrics: { failures: number; successes: number; state: CircuitState; lastStateChangeAt: number }
```

Closed → open after `failureThreshold` consecutive **filtered** failures. Open → half-open lazily on the next `canExecute()` after `cooldownMs`. Half-open admits up to `halfOpenMax` probes: one success closes the breaker (and resets the failure counter); one failure re-opens it with a fresh cooldown.

### Concurrency

```ts
new Semaphore(limit: number)
semaphore.acquire(): Promise<() => void> // FIFO release function
semaphore.tryAcquire(): (() => void) | undefined
semaphore.withLock<T>(fn: () => Promise<T>): Promise<T> // always releases
semaphore.active: number
semaphore.queued: number

new RateLimiter({ tokensPerSecond: number, burst: number, now?: () => number })
await limiter.acquire(): Promise<void> // waits until a whole token is available
limiter.availableTokens: number // fractional; refilled lazily
```

The semaphore queues waiters in FIFO order — no starvation. The rate limiter is a token bucket: it starts full, refills continuously at `tokensPerSecond`, and caps at `burst`.

### Timeout

```ts
class TimeoutError extends Error

async function withTimeout<T>(
  promise: Promise<T> | (() => Promise<T>),
  ms: number,
  label?: string,
  signal?: AbortSignal,
): Promise<T>
```

Races the operation against a timer. The timer is **always** cleared (resolve, reject, timeout or abort) — no lingering handles. The function form defers promise creation. An aborted `signal` rejects with `ProviderError.canceled()` before the timer fires.

### Routing

```ts
interface LLMProvider {
  name: string
  complete(req: LLMRequest): Promise<LLMResponse>
}

new Router(
  routes: { model: string; providers: LLMProvider[] }[],
  opts?: { defaultProviders?: LLMProvider[] },
)

router.route(model: string): {
  providers: LLMProvider[]
  matched: boolean // a route's model literally equals the request model
  viaDefault: boolean // the constructor's defaultProviders were used
}
```

Resolution order: exact route match → `'*'` route (named default) → `defaultProviders` → `RouterError`. The returned chain is a copy; mutating it does not affect the router.

### The client

```ts
new ResilientClient({
  router: Router, // required
  retry?: RetryPolicy, // default { maxAttempts: 3, ... }
  breakers?: Map<string, CircuitBreaker> | { get(provider: string): CircuitBreaker },
  concurrency?: Map<string, Semaphore> | { get(provider: string): Semaphore },
  defaultTimeoutMs?: number, // default 30000, overridden by req.timeoutMs
  breakerDefaults?: CircuitBreakerOptions, // for lazily-created breakers
  concurrencyDefault?: number, // default 4, for lazily-created semaphores
})

await client.complete(req, { signal?: AbortSignal }): Promise<LLMResponse & { telemetry: Attempt[] }>
```

On failure the thrown `ProviderError` carries the same telemetry as `error.telemetry`. `invalid_request` and `canceled` are terminal (no failover); everything else fails over. When the whole chain is exhausted, the **last** error is rethrown.

## Design decisions

### Circuit breakers are per provider, not per model or per route

A provider's health is a property of the _provider_ (its capacity, its quota, its network path), not of the model you asked it for. Route `gpt-4o → [openai, azure-openai]` and `gpt-4o-mini → [openai, gateway]` share one breaker for `openai`: when OpenAI is down, both routes skip it immediately instead of each discovering the outage independently. Breakers are also the only component allowed to _proactively_ skip a provider — retries alone would keep knocking on a dead door.

### Why jitter

Coordinated retries are a self-inflicted denial of service: 200 requests hit a 429, all schedule their retry 500 ms later, and the provider sees a 200× spike exactly when it asked for mercy. `full` jitter (uniform `[0, delay)`) is the default because it maximally flattens the retry wave; `equal` (uniform `[delay/2, delay)`) halves the spread when you also want to bound worst-case latency. Backoff without jitter just changes the period of the spike, not its amplitude.

### Retryable vs non-retryable taxonomy

The pipeline routes failures by classification, not vibes:

| Code              | Retryable | Pipeline behavior                                                                                   |
| ----------------- | --------- | --------------------------------------------------------------------------------------------------- |
| `rate_limit`      | yes       | retry with backoff, then fail over                                                                  |
| `overloaded`      | yes       | retry with backoff, then fail over                                                                  |
| `network`         | yes       | retry with backoff, then fail over                                                                  |
| `server`          | yes       | retry with backoff, then fail over                                                                  |
| `timeout`         | no        | **fail over immediately** — same provider is slow                                                   |
| `invalid_request` | no        | **throw immediately** — the caller's request is bad, retrying or failing over wastes both providers |
| `canceled`        | no        | **throw immediately** — the caller asked to stop                                                    |
| `unknown`         | yes       | retried and failed over conservatively                                                              |

`timeout` is deliberately non-retryable: a provider that just blew its time budget is unlikely to answer faster on attempt two, so the budget is spent on the _next_ provider instead. `unknown` errors default to retryable because LLM completion is read-mostly and unknown failures are usually transient — a custom `retryIf` tightens this when it isn't.

### Pull-based concurrency, not queue-push

`Semaphore.withLock` acquires a slot at the call site; nothing is enqueued into an internal work queue. This has three consequences: backpressure is felt by the _caller_ (its promise simply doesn't settle until a slot frees), memory is bounded by the number of waiters (not by queued payloads), and ordering is fair FIFO without a scheduler. A queue-push design would happily accept unbounded work and move the failure to a "queue full" error far from the code that caused it.

### The timeout budget covers the whole retry sequence

`withTimeout` wraps `withRetry`, so one provider gets one time budget: 30 000 ms means 30 000 ms including backoff sleeps, not `attempts × 30 000 ms`. This bounds tail latency per provider; total call latency is bounded by `providers × budget` in the worst case.

### Telemetry is a first-class return value

Every call returns `Attempt[]` — provider, attempt number, latency, `ok`, classified `errorCode`, error message. Failed calls attach the same array to the thrown error as `error.telemetry`. `attempt: 0` marks a provider the breaker skipped without a request. Outcomes that settle after a timeout or abort are ignored (sealed): the pipeline already moved on, and crediting a late success to a provider the caller never saw would corrupt both the telemetry and the breaker.

## Testing strategy

- **134 tests, all offline** — unit tests for every primitive plus one integration suite that drives the full pipeline with scripted fake providers (rate-limit bursts, hangs, invalid requests, parallel load).
- **Time is injectable everywhere it matters.** Retry tests inject a `sleep` function that records delays; circuit breaker and rate limiter tests inject a clock. No test waits on a real timeout to observe backoff growth or cooldown expiry.
- **Fake timers where timers are the unit under test** — `withTimeout` tests use `vi.useFakeTimers()` and assert `vi.getTimerCount() === 0` after settlement, proving the "no lingering handles" guarantee rather than hoping for it.
- **Property-based tests** (fast-check) for the invariants that are easy to get subtly wrong: jitter bounds (`full` ∈ `[0, delay)`, `equal` ∈ `[delay/2, delay)`), backoff capping, and `classifyHttpStatus` over the entire 5xx range.
- **Integration tests assert on call counts**, not just outcomes — e.g. "after the breaker opens, `A.complete` is never called again" is verified by asserting the call counter.
- **Coverage thresholds are enforced** in `vitest run --coverage` (85/80/85/85) and wired into CI.

## Coverage results

Current `v8` coverage across `src/`:

| Metric     | Percentage |
| ---------- | ---------- |
| Statements | 93.9%      |
| Branches   | 87.3%      |
| Functions  | 96.1%      |
| Lines      | 94.9%      |

The only deliberately uncovered line is a defensive guard in the client's provider loop (an abort check that cancellation always reaches earlier, through the timeout race).

## Integrating real SDKs

The reliable client ships fetch-based adapters for OpenAI-compatible, Anthropic and Gemini chat APIs (`createOpenAIAdapter`, `createAnthropicAdapter`, `createGeminiAdapter`), all built on the injectable `Transport` interface — pass `transport` in tests to stay offline. The low-level pipeline stays provider-agnostic on purpose: providers are a one-method interface, and every SDK wraps in a few lines. A `fetch`-based OpenAI-compatible adapter:

```ts
import { classifyHttpStatus, ProviderError } from 'llm-resilience'
import type { LLMProvider, LLMRequest, LLMResponse } from 'llm-resilience'

export function openaiCompatProvider(name: string, baseUrl: string, apiKey: string): LLMProvider {
  return {
    name,
    async complete(req: LLMRequest): Promise<LLMResponse> {
      const startedAt = Date.now()
      let response: Response
      try {
        response = await fetch(`${baseUrl}/v1/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model: req.model,
            messages: req.messages,
            max_tokens: req.maxTokens,
            temperature: req.temperature,
          }),
        })
      } catch (err) {
        throw ProviderError.network((err as Error).message, err)
      }

      if (!response.ok) {
        const body = await response.text().catch(() => '')
        const code = classifyHttpStatus(response.status)
        throw new ProviderError(
          `${name} responded ${response.status}: ${body.slice(0, 200)}`,
          code,
          code !== 'invalid_request',
          { status: response.status }
        )
      }

      const data = (await response.json()) as {
        choices?: { message?: { content?: string } }[]
        usage?: { prompt_tokens?: number; completion_tokens?: number }
      }
      return {
        text: data.choices?.[0]?.message?.content ?? '',
        provider: name,
        model: req.model,
        usage: {
          inputTokens: data.usage?.prompt_tokens ?? 0,
          outputTokens: data.usage?.completion_tokens ?? 0,
        },
        latencyMs: Date.now() - startedAt,
      }
    },
  }
}
```

Wrapping an official SDK is the same shape: catch its typed errors, map them to `ProviderError` codes (`classifyHttpStatus` handles raw statuses), and rethrow. The resilience layer never needs to know the SDK exists. For streaming responses, compose with [strictstream](https://github.com/dev-javadmaleki-code/strictstream) (same portfolio): `llm-resilience` for the call, `strictstream` for the stream.

## LangChain.js adapter (optional)

`llm-resilience` exposes an optional LangChain adapter as a subpath export:

```bash
npm install llm-resilience @langchain/core   # peer dependency, optional
```

```ts
import { ReliableChatModel } from 'llm-resilience/langchain'

const model = new ReliableChatModel({
  config: {
    deployments: [/* OpenAI-compatible, Anthropic, Gemini … */],
    policies: { routing: { mode: 'weighted' }, breaker: { failureThreshold: 5 } },
  },
  requestDefaults: { idempotency: 'replayable', maxTokens: 512 },
})

// a normal LangChain chat model — with failover, breakers, queues, budgets
const answer = await model.invoke('Why is the sky blue?')
const chain = model.pipe(new StringOutputParser())
```

`HumanMessage` → `user`, `AIMessage` → `assistant`, `SystemMessage` → `system`;
content blocks are flattened to text; tool-call messages are rejected fast
(call the client directly for tool pipelines). Every `invoke`/`batch` call is
routed by the reliable client, and `model.lastResult` carries the routing
outcome (selected deployment, attempts, usage) for observability.

The adapter is **optional**: `@langchain/core` is an optional peer dependency —
installing `llm-resilience` without LangChain never loads the module. The
adapter is tested (9 cases) against the real `@langchain/core` interfaces with
scripted transports.

## Documentation

| Document                                     | Contents                                                                                         |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Two-layer system overview with Mermaid diagrams, failover/abort/determinism flows, module rules  |
| [docs/DECISIONS.md](docs/DECISIONS.md)       | 12-entry numbered decision log (transport seam, budgets, fixed failover, abort race, EMA policy) |
| [docs/TESTING.md](docs/TESTING.md)           | Test policy, 254-case suite inventory, invariants, coverage gates                                |
| [docs/BENCHMARKS.md](docs/BENCHMARKS.md)     | Measured overhead of every reliability stage (`npm run bench`)                                   |
| [docs/SECURITY.md](docs/SECURITY.md)         | Threat model: credentials, untrusted responses, signal hygiene, supply chain                     |
| [docs/RESEARCH.md](docs/RESEARCH.md)         | Grounding: retry storms, jitter, Retry-After, idempotency classes, EMA routing                   |

## Roadmap

- [ ] Streaming responses (`for await` over a resilient call) — likely via `strictstream` composition.
- [ ] `Retry-After` header awareness for `rate_limit` errors (delay floor instead of backoff).
- [ ] Per-provider `RateLimiter` integration into the client pipeline (today it is a standalone primitive).
- [ ] Budget-aware routing: weight failover order by recent latency/telemetry, not just configured order.
- [ ] Optional Prometheus-style metrics export (`metrics()` snapshots over a window).
- [ ] Request de-duplication (coalesce identical in-flight completions).

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Quality gates: `npm run lint`, `npm run format:check`, `npm run typecheck`, `npm run test:coverage`, `npm run build`.

## License

[MIT](LICENSE) © dev-javadmaleki-code
