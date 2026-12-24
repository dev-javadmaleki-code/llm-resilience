# Security review

Threat model: this library sits between an application and LLM providers. The interesting risks are credential handling, untrusted response bodies, abort/signal misuse, and the supply chain of the library itself.

## Findings and mitigations

**Credentials.** API keys live in per-deployment configuration (`DeploymentConfig.apiKey`) or the adapter's options. They are attached as `Authorization` headers at request time and are **never embedded in error messages, telemetry events, or failure metadata** — error payloads carry the provider's own response text, truncated. `DeploymentFailure` records carry code/status/message/duration, not headers or keys. Callers should still treat provider response bodies as potentially sensitive; they are truncated to 200 characters in failure metadata.

**Untrusted provider responses.** Responses are parsed strictly: JSON bodies are validated shape-first (missing `choices`, `content.parts`, etc. raise `ProviderProtocolError`, never a crash); usage numbers are coerced defensively; an oversized body is whatever the transport returns — the library imposes no buffer (the caller's transport owns that policy; `fetchTransport` uses the platform `fetch` defaults).

**Abort/signal hygiene.** Listener leaks are a classic reliability bug: every `addEventListener('abort', ...)` in the request path is matched by a `removeEventListener` in a `finally`, and the timeout suite asserts `vi.getTimerCount() === 0` after settlement. The queue detaches waiter listeners when their call settles (line-audited in `queue.ts`'s waiter cleanup).

**Injection surfaces.** There are no `eval`-like paths. Request bodies are `JSON.stringify` of typed structures; `joinUrl` concatenates user-provided base URLs with fixed paths. Base URLs are deployment configuration (trusted operator input), not attacker input. Metadata keys in failures are library-controlled strings.

**Supply chain.** Zero runtime dependencies (D1) — the transitive install tree is dev-only (vitest, eslint, prettier, tsup, TypeScript, tinybench, `@types/node`), verified via the lockfile audit on install. No postinstall scripts.

**Denial of service / resource exhaustion.** Concurrency is bounded per provider (`queue.concurrency`), queue capacity is explicit (`capacity`, overflowing calls fail fast with `QueueOverflowError`), retry storms are bounded by `RetryBudget` (retry ratio per window) plus `maxAttempts`/`maxAttemptsPerDeployment`, cost is bounded by `CostBudget`, and total call latency by the deadline policy. One deliberate non-goal: an injected transport that ignores its abort signal cannot be _terminated_ — the library stops waiting (the race, D6) and abandons the promise; cleaning up the abandoned promise is the transport's responsibility.

**Information flow.** Telemetry handlers receive routing explanations (mode, selected id, candidate scores), attempt events and error summaries — enough to debug routing without containing request content beyond what the caller logs. The `redaction` of prompt content is intentionally _not_ this library's job: `genai-otel-kit` in this portfolio owns privacy-aware telemetry.
