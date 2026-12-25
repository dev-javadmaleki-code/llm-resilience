/**
 * Quick start: a reliable client with two deployments and a scripted
 * transport — failover, retries and routing observability, fully offline.
 *
 * Run:  npm run build && node examples/quick-start.mjs
 */
import { createReliableClient, AllDeploymentsFailedError } from '../dist/index.js'

const deployments = [
  {
    id: 'openai-primary',
    provider: 'openai',
    adapter: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    model: 'example-standard',
    apiKey: '',
  },
  {
    id: 'openai-backup',
    provider: 'openai',
    adapter: 'openai',
    baseUrl: 'https://backup.example.com/v1',
    model: 'example-standard',
    apiKey: '',
  },
]

// A scripted transport: the primary fails its first request with a 500,
// the backup answers. In production you would use the default
// `fetchTransport` instead. Transports speak the standard `Response`
// shape (`ok`, `headers.get`, `text`).
let primaryCalls = 0
const transport = async (request) => {
  if (request.url.includes('api.openai.com')) {
    primaryCalls++
    if (primaryCalls === 1) {
      return new Response(JSON.stringify({ error: { message: 'boom' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }
  }
  return new Response(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'failover worked' } }],
      usage: { prompt_tokens: 9, completion_tokens: 3 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  )
}

const client = createReliableClient({
  deployments,
  policies: {
    routing: { mode: 'round-robin' },
    retry: { initialDelayMs: 0, jitter: 'none' },
  },
  transport,
})

try {
  const result = await client.chat(
    { messages: [{ role: 'user', content: 'hello' }] },
    { idempotency: 'safe' } // allow retries after a sent request
  )
  console.log('answer:      ', result.text)
  console.log('deployment:  ', result.deploymentId, `(${result.attempts} attempts)`)
} catch (error) {
  if (error instanceof AllDeploymentsFailedError) {
    console.error('all deployments failed:', error.reason, error.failures.length, 'failures')
  } else {
    throw error
  }
} finally {
  await client.close()
}
