# Engineering research

Notes grounding the reliability techniques implemented here; see `docs/DECISIONS.md` for the decision log.

## Retry storms and why "retry harder" fails open systems

Metz's classic "How to fix 1400 errors in production with one line of code" (and the AWS guidance it references) describes the failure mode: when a provider degrades and every client retries with the same delay, synchronized retries sustain or amplify the outage. The standard arsenal, all implemented here:

- **Exponential backoff with cap** (`initialDelayMs · multiplier^(n−1)`, capped at `maxDelayMs`) so demand decays over successive failures;
- **Jitter** (full/equal/none — AWS Architecture Blog, "Exponential Backoff and Jitter", 2015: full jitter outperforms equal jitter at the tail under contention);
- **Retry budgets** (retry ratio per window) so a fleet cannot spend more than a configured share of its calls on retries;
- **Circuit breakers** so a failing provider is _not_ hammered while it recovers.

## Circuit breakers: probe-based recovery

Half-open recovery is classic (Nygard, _Release It!_), but the probe discipline matters: this implementation admits a bounded number of probe requests while half-open, releases probe tickets when a pre-execution failure occurs (the probe didn't actually test the provider), and **does not count client errors (4xx) as provider-health failures** — a 400 says the request was wrong, not that the provider is sick. One success closes the breaker; one failure re-opens it with a fresh cooldown.

## Retry-After: hints over guesses

When a provider says exactly when to retry (HTTP `Retry-After`, seconds or HTTP-date), honoring the hint beats computing a backoff guess. This implementation parses both formats, caps the hint against the retry policy's `maxDelayMs` (a hostile `Retry-After: 86400` cannot park the call), and uses it verbatim as the next delay, recorded in the retry telemetry event. This follows the HTTP 7231 semantics; 429 handling follows the 6585 draft's intent.

## Idempotency classes (IETF draft-ietf-httpapi-idempotency-key-header)

Retrying a non-idempotent call can double-charge or double-execute. The orchestrator classifies calls as `safe` / `replayable` / `unknown` (HTTP-method semantics transplanted to LLM calls): an executed `unknown` failure does **not** auto-retry (the gate refuses), while pre-execution failures fail over freely (D4 — nothing was sent, so there is nothing to double-apply).

## Latency-aware routing: EMA on successes only

Latency-based routing needs a cheap, robust estimator. An EMA (`ema += α·(latency − ema)`, α = 0.3) tracks recent behavior without storing history. The critical correctness detail: **only successful attempts update the estimate** (D11) — a timeout measures the timeout policy, not the service's latency, and would poison the routing signal.

## Rank-based vs score-based combination

Related finding from the retrieval side (see `hybrid-retrieval-engine`'s RESEARCH): combining _scores_ from different systems is unreliable when they are uncalibrated. The router's weighted/latency/cost modes therefore combine **normalized or self-consistent signals** (weights, EMAs, user-supplied cost tables) rather than raw heterogeneous scores.
