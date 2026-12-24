import type { LLMRequest, LLMResponse } from './types.js'

/**
 * A chat completion backend. Implementations wrap any provider SDK (OpenAI,
 * Anthropic, Gemini, an OpenAI-compatible gateway, or a test fake).
 */
export interface LLMProvider {
  /** Provider identifier; also the key for breakers and semaphores. */
  name: string
  /** Performs one completion. Should throw typed errors where possible. */
  complete(req: LLMRequest): Promise<LLMResponse>
}

/** Thrown when no route matches a model. */
export class RouterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RouterError'
  }
}

/** One model → ordered provider chain route. */
export interface Route {
  /** Exact model name, or `'*'` for the named default route. */
  model: string
  /** Providers to try, in failover order. */
  providers: LLMProvider[]
}

/** Constructor options for {@link Router}. */
export interface RouterOptions {
  /** Last-resort provider chain when no route (exact or `'*'`) matches. */
  defaultProviders?: LLMProvider[]
}

/** Result of resolving a model to a provider chain. */
export interface RouteResult {
  /** The resolved provider chain, in failover order. */
  providers: LLMProvider[]
  /** True when a route's `model` literally equals the requested model. */
  matched: boolean
  /** True when `defaultProviders` were used (no route matched at all). */
  viaDefault: boolean
}

function assertProviders(providers: LLMProvider[], what: string): void {
  if (!Array.isArray(providers) || providers.length === 0) {
    throw new TypeError(`${what} must be a non-empty array of providers`)
  }
  for (const provider of providers) {
    if (
      typeof provider !== 'object' ||
      provider === null ||
      typeof provider.name !== 'string' ||
      provider.name.length === 0 ||
      typeof provider.complete !== 'function'
    ) {
      throw new TypeError(`${what} contains an invalid provider (needs name + complete)`)
    }
  }
}

/**
 * Maps model names to ordered provider chains.
 *
 * Resolution order:
 *
 * 1. **Exact match** — the first route whose `model` equals the requested
 *    model (`matched: true`).
 * 2. **`'*'` route** — a named default route (`matched: false`,
 *    `viaDefault: false`).
 * 3. **`defaultProviders`** — constructor fallback (`matched: false`,
 *    `viaDefault: true`).
 * 4. Otherwise a {@link RouterError} is thrown.
 *
 * @example
 * ```ts
 * const router = new Router(
 *   [
 *     { model: 'gpt-4o', providers: [openai, azureOpenai] },
 *     { model: '*', providers: [openai] },
 *   ],
 *   { defaultProviders: [openai] },
 * )
 * ```
 */
export class Router {
  private readonly routes: Route[]
  private readonly defaultProviders: LLMProvider[] | undefined

  constructor(routes: Route[], opts: RouterOptions = {}) {
    if (!Array.isArray(routes)) {
      throw new TypeError(`routes must be an array, received ${typeof routes}`)
    }
    for (const route of routes) {
      if (
        typeof route !== 'object' ||
        route === null ||
        typeof route.model !== 'string' ||
        route.model.length === 0
      ) {
        throw new TypeError('every route needs a non-empty model string')
      }
      assertProviders(route.providers, `providers for route "${route.model}"`)
    }
    if (opts.defaultProviders !== undefined) {
      assertProviders(opts.defaultProviders, 'defaultProviders')
    }
    this.routes = [...routes]
    this.defaultProviders = opts.defaultProviders
  }

  /**
   * Resolves a model to its provider chain. The returned array is a copy;
   * mutating it does not affect the router.
   */
  route(model: string): RouteResult {
    if (typeof model !== 'string' || model.length === 0) {
      throw new RouterError(`cannot route an empty model`)
    }
    const exact = this.routes.find((r) => r.model === model)
    if (exact) {
      return { providers: [...exact.providers], matched: true, viaDefault: false }
    }
    const wildcard = this.routes.find((r) => r.model === '*')
    if (wildcard) {
      return { providers: [...wildcard.providers], matched: false, viaDefault: false }
    }
    if (this.defaultProviders) {
      return { providers: [...this.defaultProviders], matched: false, viaDefault: true }
    }
    throw new RouterError(`no route configured for model "${model}"`)
  }
}
