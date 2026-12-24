/**
 * Google Gemini generateContent adapter (native fetch, no SDK).
 *
 * Wire protocol (documented shape, see docs/RESEARCH.md):
 * - `POST {baseUrl}/v1beta/models/{model}:generateContent`
 * - auth via the `x-goog-api-key` header (the key never appears in the URL,
 *   which keeps it out of access logs);
 * - body: `contents[]` with `role: 'user' | 'model'` (assistant maps to
 *   `model`), `parts: [{ text }]`; system messages are lifted into
 *   `systemInstruction.parts[]`; `generationConfig` carries
 *   `temperature` / `maxOutputTokens`;
 * - response: `candidates[0].content.parts[].text` (non-text parts are
 *   skipped and joined), usage from `usageMetadata.promptTokenCount` /
 *   `usageMetadata.candidatesTokenCount`.
 */
import { ProviderProtocolError } from '../core/errors.js'
import { httpErrorFromResponse, parseJsonBody, postJson } from './http.js'
import { fetchTransport } from './transport.js'
import type { AdapterOptions, AdapterResult, ProviderAdapter } from './types.js'
import { joinUrl } from './types.js'
import type { ClassificationOptions } from './http.js'

interface GeminiResponseShape {
  candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }>
  usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown }
}

export function createGeminiAdapter(options: AdapterOptions = {}): ProviderAdapter {
  const transport = options.transport ?? fetchTransport
  const classification: ClassificationOptions = options
  return {
    kind: 'gemini',
    async execute(request, deployment, signal) {
      const systemMessages = request.messages.filter((message) => message.role === 'system')
      const contents = request.messages
        .filter((message) => message.role !== 'system')
        .map((message) => ({
          role: message.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: message.content }],
        }))
      const body: Record<string, unknown> = { contents }
      if (systemMessages.length > 0) {
        body.systemInstruction = {
          parts: systemMessages.map((message) => ({ text: message.content })),
        }
      }
      const generationConfig: Record<string, unknown> = {}
      if (request.temperature !== undefined) generationConfig.temperature = request.temperature
      if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens
      if (Object.keys(generationConfig).length > 0) {
        body.generationConfig = generationConfig
      }

      const response = await postJson(transport, {
        url: joinUrl(
          deployment.baseUrl,
          `/v1beta/models/${encodeURIComponent(deployment.model)}:generateContent`
        ),
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': deployment.apiKey,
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
      const raw = parseJsonBody(response.bodyText, 'gemini')
      const parsed = raw as GeminiResponseShape
      const candidate = parsed.candidates?.[0]
      const parts = candidate?.content?.parts
      if (!Array.isArray(parts)) {
        throw new ProviderProtocolError('gemini: expected candidates[0].content.parts to be an array')
      }
      const text = parts
        .map((part) => (typeof part.text === 'string' ? part.text : ''))
        .join('')
      const inputTokens = numberOrUndefined(parsed.usageMetadata?.promptTokenCount)
      const outputTokens = numberOrUndefined(parsed.usageMetadata?.candidatesTokenCount)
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
