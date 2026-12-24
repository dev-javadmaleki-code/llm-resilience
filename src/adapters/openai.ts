/**
 * OpenAI-compatible chat-completions adapter (native fetch, no SDK).
 *
 * Wire protocol (documented shape, see docs/RESEARCH.md):
 * - `POST {baseUrl}/chat/completions`
 * - headers: `Authorization: Bearer <apiKey>`, `Content-Type: application/json`
 * - body: `{ model, messages: [{ role, content }], max_tokens?, temperature? }`
 * - response: `choices[0].message.content` plus `usage.prompt_tokens` /
 *   `usage.completion_tokens`.
 *
 * Works with OpenAI and OpenAI-compatible gateways (they differ in baseUrl
 * and model names, not in shape).
 */
import { ProviderProtocolError } from '../core/errors.js'
import { httpErrorFromResponse, parseJsonBody, postJson } from './http.js'
import { fetchTransport } from './transport.js'
import type { AdapterOptions, AdapterResult, ProviderAdapter } from './types.js'
import { joinUrl } from './types.js'
import type { ClassificationOptions } from './http.js'

interface OpenAIResponseShape {
  choices?: Array<{ message?: { content?: unknown } }>
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown }
}

export function createOpenAIAdapter(options: AdapterOptions = {}): ProviderAdapter {
  const transport = options.transport ?? fetchTransport
  const classification: ClassificationOptions = options
  return {
    kind: 'openai',
    async execute(request, deployment, signal) {
      const body: Record<string, unknown> = {
        model: deployment.model,
        messages: request.messages.map((message) => ({
          role: message.role,
          content: message.content,
        })),
      }
      if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens
      if (request.temperature !== undefined) body.temperature = request.temperature

      const response = await postJson(transport, {
        url: joinUrl(deployment.baseUrl, '/chat/completions'),
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${deployment.apiKey}`,
          ...deployment.headers,
        },
        body: JSON.stringify(body),
        signal,
      })
      if (!response.ok) {
        throw httpErrorFromResponse(
          response.status,
          response.retryAfterHeader,
          response.bodyText,
          classification
        )
      }
      const raw = parseJsonBody(response.bodyText, 'openai')
      const parsed = raw as OpenAIResponseShape
      const content = parsed.choices?.[0]?.message?.content
      if (typeof content !== 'string') {
        throw new ProviderProtocolError(
          `openai: expected choices[0].message.content to be a string, got ${typeof content}`
        )
      }
      const inputTokens = numberOrUndefined(parsed.usage?.prompt_tokens)
      const outputTokens = numberOrUndefined(parsed.usage?.completion_tokens)
      const usage =
        inputTokens !== undefined || outputTokens !== undefined
          ? { inputTokens, outputTokens }
          : undefined
      return { text: content, usage, raw }
    },
  }
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
