/**
 * Adapter-internal shared types and URL helpers.
 */
import type { ChatRequest, ChatUsage, ResolvedDeployment } from '../core/types.js'
import type { ClassificationOptions } from './http.js'
import type { Transport } from './transport.js'

/** Normalized adapter result (protocol-specific raw kept for power users). */
export interface AdapterResult {
  text: string
  usage?: ChatUsage
  raw: unknown
}

export interface ProviderAdapter {
  readonly kind: 'openai' | 'anthropic' | 'gemini'
  execute(
    request: ChatRequest,
    deployment: ResolvedDeployment,
    signal: AbortSignal
  ): Promise<AdapterResult>
}

export interface AdapterOptions extends ClassificationOptions {
  /** Injectable transport. Defaults to native-fetch-backed `fetchTransport`. */
  transport?: Transport
}

/** Join an API base URL and a path segment without double slashes. */
export function joinUrl(base: string, path: string): string {
  return base.endsWith('/') ? base.slice(0, -1) + path : base + path
}
