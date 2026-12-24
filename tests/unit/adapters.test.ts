import { describe, expect, it } from 'vitest'
import {
  createAnthropicAdapter,
  createGeminiAdapter,
  createOpenAIAdapter,
} from '../../src/index.js'
import type { ProviderAdapter, ResolvedDeployment, TransportRequest } from '../../src/index.js'
import {
  anthropicText,
  geminiText,
  openAiText,
  providerError,
  toResponse,
} from '../fixtures/transports.js'

/** Captured requests let tests assert exact wire formats — offline. */
function capturingTransport(
  handler: (
    request: TransportRequest
  ) => Promise<Parameters<typeof toResponse>[0]> | Parameters<typeof toResponse>[0]
) {
  const requests: TransportRequest[] = []
  const transport = async (request: TransportRequest) => {
    requests.push(request)
    return toResponse(await handler(request))
  }
  return { transport, requests }
}

const openaiDeployment: ResolvedDeployment = {
  id: 'openai-a',
  provider: 'openai',
  adapter: 'openai',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  apiKey: 'sk-test',
  headers: { 'x-custom': 'yes' },
  weight: 1,
  timeoutMs: null,
  cost: null,
}

const anthropicDeployment: ResolvedDeployment = {
  ...openaiDeployment,
  id: 'anthropic-a',
  provider: 'anthropic',
  adapter: 'anthropic',
  baseUrl: 'https://api.anthropic.com',
  model: 'claude-sonnet-4',
}

const geminiDeployment: ResolvedDeployment = {
  ...openaiDeployment,
  id: 'gemini-a',
  provider: 'gemini',
  adapter: 'gemini',
  baseUrl: 'https://generativelanguage.googleapis.com',
  model: 'gemini-2.0-flash',
}

const signal = new AbortController().signal
const request = {
  messages: [
    { role: 'system' as const, content: 'be terse' },
    { role: 'user' as const, content: 'hi' },
  ],
  maxTokens: 64,
  temperature: 0.2,
}

describe('openai adapter', () => {
  it('builds the documented wire request', async () => {
    const capture = capturingTransport(() => openAiText('hello'))
    const adapter = createOpenAIAdapter({ transport: capture.transport })
    await adapter.execute(request, openaiDeployment, signal)
    const sent = capture.requests[0]
    expect(sent?.url).toBe('https://api.openai.com/v1/chat/completions')
    expect(sent?.method).toBe('POST')
    expect(sent?.headers.authorization).toBe('Bearer sk-test')
    expect(sent?.headers['content-type']).toBe('application/json')
    expect(sent?.headers['x-custom']).toBe('yes')
    expect(JSON.parse(sent?.body ?? '{}')).toEqual({
      model: 'gpt-4o-mini',
      messages: request.messages,
      max_tokens: 64,
      temperature: 0.2,
    })
  })

  it('normalizes responses and usage', async () => {
    const capture = capturingTransport(() => openAiText('the answer', { input: 11, output: 22 }))
    const adapter = createOpenAIAdapter({ transport: capture.transport })
    const result = await adapter.execute(request, openaiDeployment, signal)
    expect(result.text).toBe('the answer')
    expect(result.usage).toEqual({ inputTokens: 11, outputTokens: 22 })
    expect((result.raw as { choices: unknown[] }).choices).toHaveLength(1)
  })

  it('tolerates a missing usage block', async () => {
    const capture = capturingTransport(() => openAiText('no usage'))
    const adapter = createOpenAIAdapter({ transport: capture.transport })
    const result = await adapter.execute(request, openaiDeployment, signal)
    expect(result.usage).toBeUndefined()
  })

  it('raises a protocol error when choices[0].message.content is not a string', async () => {
    const capture = capturingTransport(() => ({
      status: 200,
      body: '{"choices":[{"message":{"content":null}}]}',
    }))
    const adapter = createOpenAIAdapter({ transport: capture.transport })
    await expect(adapter.execute(request, openaiDeployment, signal)).rejects.toThrow(
      /choices\[0\].message.content/
    )
  })

  it('classifies HTTP errors (429 with Retry-After, capped)', async () => {
    const capture = capturingTransport(() => providerError(429, 'limited', { 'retry-after': '3' }))
    const adapter = createOpenAIAdapter({ transport: capture.transport, maxRetryAfterMs: 1_000 })
    const failure = adapter.execute(request, openaiDeployment, signal)
    await expect(failure).rejects.toMatchObject({
      code: 'rate_limited',
      retryAfterMs: 1_000, // capped from 3000ms
      status: 429,
    })
  })

  it('trailing slash in baseUrl does not produce double slashes', async () => {
    const capture = capturingTransport(() => openAiText('ok'))
    const adapter = createOpenAIAdapter({ transport: capture.transport })
    await adapter.execute(
      request,
      { ...openaiDeployment, baseUrl: 'https://api.openai.com/v1/' },
      signal
    )
    expect(capture.requests[0]?.url).toBe('https://api.openai.com/v1/chat/completions')
  })
})

describe('anthropic adapter', () => {
  it('builds the documented wire request (system lifted, max_tokens defaulted)', async () => {
    const capture = capturingTransport(() => anthropicText('hello'))
    const adapter = createAnthropicAdapter({ transport: capture.transport })
    await adapter.execute(
      { messages: [{ role: 'user', content: 'hi' }] },
      anthropicDeployment,
      signal
    )
    const sent = capture.requests[0]
    expect(sent?.url).toBe('https://api.anthropic.com/v1/messages')
    expect(sent?.headers['x-api-key']).toBe('sk-test')
    expect(sent?.headers['anthropic-version']).toBe('2023-06-01')
    expect(JSON.parse(sent?.body ?? '{}')).toEqual({
      model: 'claude-sonnet-4',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
    })
  })

  it('lifts system messages into the top-level system field and passes options', async () => {
    const capture = capturingTransport(() => anthropicText('ok'))
    const adapter = createAnthropicAdapter({ transport: capture.transport })
    await adapter.execute(request, anthropicDeployment, signal)
    const body = JSON.parse(capture.requests[0]?.body ?? '{}')
    expect(body.system).toBe('be terse')
    expect(body.messages).toEqual([{ role: 'user', content: 'hi' }])
    expect(body.max_tokens).toBe(64)
    expect(body.temperature).toBe(0.2)
  })

  it('joins multiple text blocks and maps usage', async () => {
    const capture = capturingTransport(() => ({
      status: 200,
      body: JSON.stringify({
        content: [
          { type: 'text', text: 'part one ' },
          { type: 'text', text: 'part two' },
        ],
        usage: { input_tokens: 7, output_tokens: 9 },
      }),
    }))
    const adapter = createAnthropicAdapter({ transport: capture.transport })
    const result = await adapter.execute(request, anthropicDeployment, signal)
    expect(result.text).toBe('part one part two')
    expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 9 })
  })

  it('rejects non-array content with a protocol error', async () => {
    const capture = capturingTransport(() => ({ status: 200, body: '{"content":"nope"}' }))
    const adapter = createAnthropicAdapter({ transport: capture.transport })
    await expect(adapter.execute(request, anthropicDeployment, signal)).rejects.toThrow(
      /content.*array/
    )
  })

  it('classifies non-retryable HTTP errors (401)', async () => {
    const capture = capturingTransport(() => providerError(401, 'invalid x-api-key'))
    const adapter = createAnthropicAdapter({ transport: capture.transport })
    await expect(adapter.execute(request, anthropicDeployment, signal)).rejects.toMatchObject({
      code: 'provider_http_non_retryable',
      status: 401,
    })
  })
})

describe('gemini adapter', () => {
  it('builds the documented wire request (header auth, model in path)', async () => {
    const capture = capturingTransport(() => geminiText('hello'))
    const adapter = createGeminiAdapter({ transport: capture.transport })
    await adapter.execute({ messages: [{ role: 'user', content: 'hi' }] }, geminiDeployment, signal)
    const sent = capture.requests[0]
    expect(sent?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent'
    )
    expect(sent?.headers['x-goog-api-key']).toBe('sk-test')
    expect(JSON.parse(sent?.body ?? '{}')).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    })
  })

  it('maps assistant role, systemInstruction and generationConfig', async () => {
    const capture = capturingTransport(() => geminiText('ok'))
    const adapter = createGeminiAdapter({ transport: capture.transport })
    await adapter.execute(
      {
        messages: [
          { role: 'system', content: 'be terse' },
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello?' },
          { role: 'user', content: 'and now?' },
        ],
        maxTokens: 32,
        temperature: 0.7,
      },
      geminiDeployment,
      signal
    )
    const body = JSON.parse(capture.requests[0]?.body ?? '{}')
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'hi' }] },
      { role: 'model', parts: [{ text: 'hello?' }] },
      { role: 'user', parts: [{ text: 'and now?' }] },
    ])
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'be terse' }] })
    expect(body.generationConfig).toEqual({ temperature: 0.7, maxOutputTokens: 32 })
  })

  it('encodes special characters in the model path', async () => {
    const capture = capturingTransport(() => geminiText('ok'))
    const adapter = createGeminiAdapter({ transport: capture.transport })
    await adapter.execute(
      { messages: [{ role: 'user', content: 'hi' }] },
      { ...geminiDeployment, model: 'models/gemini-2.0-flash' },
      signal
    )
    expect(capture.requests[0]?.url).toContain(
      '/v1beta/models/models%2Fgemini-2.0-flash:generateContent'
    )
  })

  it('joins text parts, skips non-text parts, and maps usage', async () => {
    const capture = capturingTransport(() => ({
      status: 200,
      body: JSON.stringify({
        candidates: [
          {
            content: {
              parts: [{ text: 'a' }, { functionCall: { name: 'x' } }, { text: 'b' }],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 6 },
      }),
    }))
    const adapter = createGeminiAdapter({ transport: capture.transport })
    const result = await adapter.execute(request, geminiDeployment, signal)
    expect(result.text).toBe('ab')
    expect(result.usage).toEqual({ inputTokens: 4, outputTokens: 6 })
  })

  it('rejects responses without candidates[0].content.parts', async () => {
    const capture = capturingTransport(() => ({ status: 200, body: '{"candidates":[]}' }))
    const adapter = createGeminiAdapter({ transport: capture.transport })
    await expect(adapter.execute(request, geminiDeployment, signal)).rejects.toThrow(
      /candidates\[0\].content.parts/
    )
  })

  it('classifies HTTP 529 as retryable via the shared options', async () => {
    const capture = capturingTransport(() => providerError(529, 'overloaded'))
    const adapter = createGeminiAdapter({ transport: capture.transport })
    await expect(adapter.execute(request, geminiDeployment, signal)).rejects.toMatchObject({
      code: 'provider_http_retryable',
      status: 529,
      retryable: true,
    })
  })
})

describe('adapter transport injection', () => {
  it('network rejections become NetworkError', async () => {
    const transport = async () => {
      throw new TypeError('fetch failed')
    }
    const adapter: ProviderAdapter = createOpenAIAdapter({ transport })
    await expect(adapter.execute(request, openaiDeployment, signal)).rejects.toMatchObject({
      code: 'network_error',
      retryable: true,
    })
  })

  it('aborted transports become RequestAbortedError', async () => {
    const transport = async () => {
      throw new DOMException('aborted', 'AbortError')
    }
    const adapter = createOpenAIAdapter({ transport })
    await expect(adapter.execute(request, openaiDeployment, signal)).rejects.toMatchObject({
      code: 'aborted',
      retryable: false,
    })
  })

  it('malformed JSON bodies become ProviderProtocolError', async () => {
    const transport = async () => toResponse({ status: 200, body: 'not json' })
    const adapter = createOpenAIAdapter({ transport })
    await expect(adapter.execute(request, openaiDeployment, signal)).rejects.toMatchObject({
      code: 'provider_protocol',
    })
  })
})
