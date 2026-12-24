/**
 * llm-resilience benchmark suite.
 *
 * Run with:  npm run build && npm run bench
 *
 * Uses tinybench directly (warm-up iterations before measurement; results
 * report ops/sec, mean and percentiles). Every benchmark exercises the public
 * API from dist/index.js; the full-pipeline benchmark uses an in-memory
 * transport so the numbers measure the reliability machinery (routing,
 * breaker bookkeeping, queue admission, budget accounting, telemetry), not
 * network or serialization costs.
 */
import { Bench } from 'tinybench'
import {
  ManualCircuitBreaker,
  SemaphoreLimiter,
  applyJitter,
  classifyHttpStatus,
  computeBackoffDelay,
  createReliableClient,
  defaultTimeSource,
  withRetry,
} from '../dist/index.js'

const OK_BODY = JSON.stringify({
  id: 'chatcmpl-1',
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
})

/** Instant in-memory openai-shaped transport — zero I/O, zero latency. */
const instantTransport = async () => ({
  status: 200,
  ok: true,
  headers: { get: () => null },
  text: async () => OK_BODY,
})

const REQUEST = { messages: [{ role: 'user', content: 'hello' }] }

const client = createReliableClient({
  deployments: [
    {
      id: 'openai-primary',
      provider: 'openai',
      adapter: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-bench',
    },
  ],
  policies: { routing: { mode: 'fixed', pinDeploymentId: 'openai-primary' } },
  transport: instantTransport,
})

const bench = new Bench({ warmupIterations: 10, time: 500 })

bench
  .add('createReliableClient chat round trip (in-memory transport)', async () => {
    const result = await client.chat(REQUEST)
    if (result.text !== 'ok') throw new Error('call must succeed')
  })
  .add('withRetry pass-through (no failures)', async () => {
    const value = await withRetry(async () => 1, { maxAttempts: 3, jitter: 'none' })
    if (value !== 1) throw new Error('retry wrapper must return the value')
  })
  .add('ManualCircuitBreaker canExecute + recordSuccess (closed loop)', () => {
    const breaker = new ManualCircuitBreaker({ failureThreshold: 5 })
    if (!breaker.canExecute()) throw new Error('closed breaker must admit')
    breaker.recordSuccess()
  })
  .add('SemaphoreLimiter.run uncontended (concurrency 1)', async () => {
    const limiter = new SemaphoreLimiter('bench', {
      concurrency: 1,
      capacity: 10,
      queueTimeoutMs: 1_000,
      agingStepMs: 5_000,
      time: defaultTimeSource,
    })
    const value = await limiter.run(async () => 1)
    if (value !== 1) throw new Error('limiter must return the task value')
  })
  .add('computeBackoffDelay (pure, attempt 5)', () => {
    const delay = computeBackoffDelay(
      { initialDelayMs: 100, maxDelayMs: 30_000, backoffMultiplier: 2 },
      5
    )
    if (delay !== 1_600) throw new Error('backoff formula must hold')
  })
  .add('applyJitter full (pure)', () => {
    applyJitter(1_000, 'full')
  })
  .add('classifyHttpStatus (pure, mixed statuses)', () => {
    if (classifyHttpStatus(429) !== 'rate_limit') throw new Error('classification error')
    if (classifyHttpStatus(503) !== 'server') throw new Error('classification error')
    classifyHttpStatus(400)
    classifyHttpStatus(200)
  })

await bench.run()

console.log('transport: in-memory openai-shaped responses (zero I/O)\n')
const header =
  'benchmark'.padEnd(56) +
  'ops/sec'.padStart(12) +
  '  avg (ms)'.padStart(12) +
  '  p99 (ms)'.padStart(10)
console.log(header)
console.log('-'.repeat(header.length))
for (const task of bench.tasks) {
  const result = task.result
  if (result === undefined || result.state !== 'completed') {
    console.log(`${task.name.padEnd(56)}${result?.state ?? 'skipped'}`)
    continue
  }
  const ops = Math.round(result.throughput.mean)
  console.log(
    task.name.padEnd(56) +
      ops.toLocaleString().padStart(12) +
      result.latency.mean.toFixed(4).padStart(12) +
      result.latency.p99.toFixed(4).padStart(10)
  )
}
