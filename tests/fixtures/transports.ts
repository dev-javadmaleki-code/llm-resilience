/**
 * Deterministic test fixtures: scripted transports and provider payloads.
 *
 * Tests never touch the network — every adapter call is served by a
 * `ScriptedTransport` whose responses are declared per URL prefix and can
 * be sequenced per deployment.
 */
import type { Transport, TransportRequest, TransportResponse } from '../../src/index.js'

export interface ScriptedResponse {
  status: number
  body?: string
  headers?: Record<string, string>
}

export type Responder = (
  request: TransportRequest,
  callIndex: number
) => Promise<ScriptedResponse> | ScriptedResponse

/** Build a minimal Response-shaped object. */
export function toResponse(scripted: ScriptedResponse): TransportResponse {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...scripted.headers,
  }
  return {
    status: scripted.status,
    ok: scripted.status >= 200 && scripted.status < 300,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    text: async () => scripted.body ?? '',
  }
}

/**
 * A transport whose behavior is fully scripted: `responders` are matched in
 * order against the request URL; each responder receives a per-URL call
 * counter for sequencing ("first call fails, second succeeds").
 */
export function scriptedTransport(
  ...responders: Array<{ match: string; respond: Responder }>
): Transport {
  const counters = new Map<string, number>()
  return async (request: TransportRequest): Promise<TransportResponse> => {
    for (const responder of responders) {
      if (request.url.includes(responder.match)) {
        const index = counters.get(responder.match) ?? 0
        counters.set(responder.match, index + 1)
        return toResponse(await responder.respond(request, index))
      }
    }
    return toResponse({
      status: 599,
      body: JSON.stringify({ error: `no responder matched ${request.url}` }),
    })
  }
}

/** Sequenced responder: returns each response in order, repeating the last. */
export function sequence(...responses: ScriptedResponse[]): Responder {
  let index = 0
  return () => {
    const response = responses[Math.min(index, responses.length - 1)] ?? { status: 500, body: '' }
    index++
    return response
  }
}

/** OpenAI-compatible success payload. */
export function openAiText(
  text: string,
  usage?: { input?: number; output?: number }
): ScriptedResponse {
  return {
    status: 200,
    body: JSON.stringify({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage:
        usage === undefined
          ? undefined
          : {
              prompt_tokens: usage.input ?? 10,
              completion_tokens: usage.output ?? 20,
              total_tokens: (usage.input ?? 10) + (usage.output ?? 20),
            },
    }),
  }
}

/** Anthropic messages success payload. */
export function anthropicText(
  text: string,
  usage?: { input?: number; output?: number }
): ScriptedResponse {
  return {
    status: 200,
    body: JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text }],
      model: 'claude-sonnet',
      stop_reason: 'end_turn',
      usage:
        usage === undefined
          ? undefined
          : { input_tokens: usage.input ?? 10, output_tokens: usage.output ?? 20 },
    }),
  }
}

/** Gemini generateContent success payload. */
export function geminiText(
  text: string,
  usage?: { input?: number; output?: number }
): ScriptedResponse {
  return {
    status: 200,
    body: JSON.stringify({
      candidates: [
        {
          content: { role: 'model', parts: [{ text }] },
          finishReason: 'STOP',
          index: 0,
        },
      ],
      usageMetadata:
        usage === undefined
          ? undefined
          : {
              promptTokenCount: usage.input ?? 10,
              candidatesTokenCount: usage.output ?? 20,
              totalTokenCount: (usage.input ?? 10) + (usage.output ?? 20),
            },
    }),
  }
}

/** HTTP error payload in a generic provider error shape. */
export function providerError(
  status: number,
  message: string,
  headers?: Record<string, string>
): ScriptedResponse {
  return { status, body: JSON.stringify({ error: { message, type: 'api_error' } }), headers }
}

/** Standard deployment fixtures (unique providers by default). */
export const deployment = {
  openaiPrimary: {
    id: 'openai-primary',
    provider: 'openai',
    adapter: 'openai' as const,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKey: 'sk-test-openai-primary',
  },
  openaiBackup: {
    id: 'openai-backup',
    provider: 'openai-backup',
    adapter: 'openai' as const,
    baseUrl: 'https://backup.example.com/v1',
    model: 'gpt-4o-mini',
    apiKey: 'sk-test-openai-backup',
  },
  anthropic: {
    id: 'anthropic-a',
    provider: 'anthropic',
    adapter: 'anthropic' as const,
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-sonnet-4',
    apiKey: 'sk-test-anthropic',
  },
  gemini: {
    id: 'gemini-a',
    provider: 'gemini',
    adapter: 'gemini' as const,
    baseUrl: 'https://generativelanguage.googleapis.com',
    model: 'gemini-2.0-flash',
    apiKey: 'sk-test-gemini',
  },
}

export const basicRequest = {
  messages: [{ role: 'user' as const, content: 'hello' }],
}
