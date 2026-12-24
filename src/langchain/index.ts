/**
 * Optional LangChain.js adapter: `ReliableChatModel`.
 *
 * Exposes an {@link createReliableClient} pipeline as a LangChain chat model,
 * so LangChain apps (agents, chains, runnables) get automatic failover,
 * circuit breaking, per-provider queues and cost budgets without changing
 * their model code.
 *
 * This subpath is optional: `@langchain/core` is a peer dependency, marked
 * optional in `peerDependenciesMeta`. Installing this package without
 * LangChain never loads this module — import it explicitly:
 *
 * ```ts
 * import { ReliableChatModel } from 'llm-resilience/langchain'
 *
 * const model = new ReliableChatModel({
 *   config: {
 *     deployments: [/* … *\/],
 *     policies: { routing: { mode: 'weighted' } },
 *   },
 * })
 * const answer = await model.invoke('Why is the sky blue?')
 * ```
 *
 * @module
 */
import {
  SimpleChatModel,
  type BaseChatModelParams,
  type BaseChatModelCallOptions,
} from '@langchain/core/language_models/chat_models'
import type { BaseMessage } from '@langchain/core/messages'
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  isAIMessage,
  isHumanMessage,
  isSystemMessage,
} from '@langchain/core/messages'
import type { CallbackManagerForLLMRun } from '@langchain/core/callbacks/manager'

import { createReliableClient, type ReliableClientConfig, type ChatResult } from '../index.js'

export type ReliableClient = ReturnType<typeof createReliableClient>

/** Constructor fields for {@link ReliableChatModel}. */
export interface ReliableChatModelFields extends BaseChatModelParams {
  /**
   * An already-configured client. When omitted, one is created from
   * {@link ReliableChatModelFields.config} (which is then required).
   */
  client?: ReliableClient
  /** Client configuration, used only when `client` is not supplied. */
  config?: ReliableClientConfig
  /** Request-level defaults applied to every call (e.g. `maxTokens`). */
  requestDefaults?: {
    maxTokens?: number
    temperature?: number
    /** Replay-safety declaration, e.g. `'safe'` to enable retries. */
    idempotency?: 'safe' | 'replayable' | 'unknown'
  }
}

/**
 * A LangChain chat model backed by `createReliableClient`.
 *
 * Message mapping: `HumanMessage` → `user`, `AIMessage` → `assistant`,
 * `SystemMessage` → `system`. Other message kinds (tool calls, function
 * messages) fail fast with a descriptive `TypeError` — this adapter targets
 * plain chat pipelines; the underlying client stays directly available.
 *
 * The reliability machinery (failover, breakers, queues, budgets) applies to
 * every `invoke`/`batch`/`generate` call; `ChatResult` metadata (routing,
 * attempts, cost) is kept on {@link ReliableChatModel.lastResult} after each
 * call for observability.
 */
export class ReliableChatModel extends SimpleChatModel {
  /** The reliable client backing this model. */
  readonly client: ReliableClient

  /** Request-level defaults applied to every call. */
  protected readonly requestDefaults: {
    maxTokens?: number
    temperature?: number
    idempotency?: 'safe' | 'replayable' | 'unknown'
  }

  /** Result of the most recent call (routing info, attempts, cost). */
  lastResult?: ChatResult

  constructor(fields: ReliableChatModelFields) {
    super(fields)
    if (fields.client !== undefined) {
      this.client = fields.client
    } else if (fields.config !== undefined) {
      this.client = createReliableClient(fields.config)
    } else {
      throw new TypeError('ReliableChatModel requires either `client` or `config`')
    }
    this.requestDefaults = fields.requestDefaults ?? {}
  }

  /** Identifier LangChain uses for tracing/serialization. */
  _llmType(): string {
    return 'llm-resilience'
  }

  /** Convert LangChain messages into the client's chat request shape. */
  protected toChatRequest(messages: BaseMessage[]): {
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>
    maxTokens?: number
    temperature?: number
  } {
    const converted = messages.map(
      (
        message
      ): {
        role: 'system' | 'user' | 'assistant'
        content: string
      } => {
        const content = flattenContent(message)
        if (isHumanMessage(message)) return { role: 'user', content }
        if (isAIMessage(message)) return { role: 'assistant', content }
        if (isSystemMessage(message)) return { role: 'system', content }
        throw new TypeError(
          `ReliableChatModel supports HumanMessage, AIMessage and SystemMessage; received ${
            message.constructor.name
          } (tool-calling pipelines should call the client directly)`
        )
      }
    )
    return {
      messages: converted,
      ...(this.requestDefaults.maxTokens !== undefined
        ? { maxTokens: this.requestDefaults.maxTokens }
        : {}),
      ...(this.requestDefaults.temperature !== undefined
        ? { temperature: this.requestDefaults.temperature }
        : {}),
    }
  }

  async _call(
    messages: BaseMessage[],
    options: BaseChatModelCallOptions,
    _runManager?: CallbackManagerForLLMRun
  ): Promise<string> {
    const request = this.toChatRequest(messages)
    const result = await this.client.chat(request, this.toCallOptions(options))
    this.lastResult = result
    return result.text
  }

  /** Merge model-level defaults with the LangChain-provided abort signal. */
  protected toCallOptions(options: BaseChatModelCallOptions): {
    signal?: AbortSignal
    idempotency?: 'safe' | 'replayable' | 'unknown'
  } {
    return {
      ...(this.requestDefaults.idempotency !== undefined
        ? { idempotency: this.requestDefaults.idempotency }
        : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    }
  }
}

/**
 * Flatten a LangChain message's content (string or content blocks) to the
 * plain text the client accepts. Complex blocks are reduced to their text
 * parts; a message with no text at all is an error, not a silent empty turn.
 */
function flattenContent(message: BaseMessage): string {
  const { content } = message
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const texts = content
      .map((block) => {
        if (typeof block === 'string') return block
        if (typeof block === 'object' && block !== null && 'text' in block) {
          return typeof block.text === 'string' ? block.text : undefined
        }
        return undefined
      })
      .filter((text): text is string => text !== undefined)
    if (texts.length > 0) return texts.join('')
  }
  throw new TypeError(
    `ReliableChatModel cannot reduce message content of type ${typeof content} to text`
  )
}

/** Re-export the message classes the adapter maps, for caller convenience. */
export { AIMessage, HumanMessage, SystemMessage }
