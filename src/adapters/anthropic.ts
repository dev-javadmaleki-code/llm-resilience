/**
 * Anthropic Messages adapter (native fetch, no SDK).
 *
 * Wire protocol (documented shape, see docs/RESEARCH.md):
 * - `POST {baseUrl}/v1/messages`
 * - headers: `x-api-key`, `anthropic-version: 2023-06-01`,
 *   `Content-Type: application/json`
 * - body: `{ model, max_tokens (required by the API — defaulted to 1024 when
 *   the caller omits it), system?, messages, temperature? }`. System messages
 *   are lifted out of `messages` into the top-level `system` field.
 * - response: `content[]` text blocks are joined; usage comes from
 *   `usage.input_tokens` / `usage.output_tokens`.
 */
import { ProviderProtocolError } from '../core/errors.js'
import { httpErrorFromResponse, parseJsonBody, postJson } from './http.js'
import { fetchTransport } from './transport.js'
import type { AdapterOptions, AdapterResult, ProviderAdapter } from './types.js'
import { joinUrl } from './types.js'
import type { ClassificationOptions } from './http.js'

const DEFAULT_MAX_TOKENS = 1024

interface AnthropicResponseShape {
  content?: Array<{ type?: unknown; text?: unknown }>
  usage?: { input_tokens?: unknown; output_tokens?: unknown }
}

export function createAnthropicAdapter(options: AdapterOptions = {}): ProviderAdapter {
  const transport = options.transport ?? fetchTransport
  const classification: ClassificationOptions = options
  return {
    kind: 'anthropic',
    async execute(request, deployment, signal) {
      const systemMessages = request.messages.filter((message) => message.role === 'system')
      const messages = request.messages
        .filter((message) => message.role !== 'system')
        .map((message) => ({ role: message.role, content: message.content }))
      const body: Record<string, unknown> = {
        model: deployment.model,
        max_tokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
        messages,
      }
      if (systemMessages.length > 0) {
        body.system = systemMessages.map((message) => message.content).join('\n\n')
      }
      if (request.temperature !== undefined) body.temperature = request.temperature

      const response = await postJson(transport, {
        url: joinUrl(deployment.baseUrl, '/v1/messages'),
        headers: {
          'content-type': 'application/json',
          'x-api-key': deployment.apiKey,
          'anthropic-version': '2023-06-01',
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
      const raw = parseJsonBody(response.bodyText, 'anthropic')
      const parsed = raw as AnthropicResponseShape
      if (!Array.isArray(parsed.content)) {
        throw new ProviderProtocolError('anthropic: expected content to be an array')
      }
      const text = parsed.content
        .filter((block) => block.type === 'text')
        .map((block) => (typeof block.text === 'string' ? block.text : ''))
        .join('')
      const inputTokens = numberOrUndefined(parsed.usage?.input_tokens)
      const outputTokens = numberOrUndefined(parsed.usage?.output_tokens)
      const usage =
        inputTokens !== undefined || outputTokens !== undefined
          ? { inputTokens, outputTokens }
          : undefined
      return { text, usage, raw }
    },
  }
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
