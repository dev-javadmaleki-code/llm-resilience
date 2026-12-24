/**
 * Adapter registry: build the adapter for a wire protocol.
 */
import type { DeploymentConfig } from '../core/types.js'
import { createAnthropicAdapter } from './anthropic.js'
import { createGeminiAdapter } from './gemini.js'
import { createOpenAIAdapter } from './openai.js'
import type { AdapterOptions, ProviderAdapter } from './types.js'

export function createAdapter(
  kind: DeploymentConfig['adapter'],
  options: AdapterOptions = {}
): ProviderAdapter {
  switch (kind) {
    case 'openai':
      return createOpenAIAdapter(options)
    case 'anthropic':
      return createAnthropicAdapter(options)
    case 'gemini':
      return createGeminiAdapter(options)
  }
}
