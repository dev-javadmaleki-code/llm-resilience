import { describe, expect, it } from 'vitest'
import { Router, RouterError } from '../../src/router.js'
import type { LLMProvider } from '../../src/router.js'

function fakeProvider(name: string): LLMProvider {
  return {
    name,
    complete: async () => ({
      text: `from ${name}`,
      provider: name,
      model: 'test-model',
      usage: { inputTokens: 1, outputTokens: 1 },
      latencyMs: 1,
    }),
  }
}

describe('Router', () => {
  it('resolves an exact model match with matched true', () => {
    const a = fakeProvider('a')
    const b = fakeProvider('b')
    const router = new Router([{ model: 'gpt-4o', providers: [a, b] }])
    expect(router.route('gpt-4o')).toEqual({
      providers: [a, b],
      matched: true,
      viaDefault: false,
    })
  })

  it('falls back to the wildcard route when no exact match exists', () => {
    const fallback = fakeProvider('fallback')
    const router = new Router([
      { model: 'gpt-4o', providers: [fakeProvider('a')] },
      { model: '*', providers: [fallback] },
    ])
    expect(router.route('claude-4')).toEqual({
      providers: [fallback],
      matched: false,
      viaDefault: false,
    })
  })

  it('prefers an exact match over the wildcard route', () => {
    const exact = fakeProvider('exact')
    const wildcard = fakeProvider('wildcard')
    const router = new Router([
      { model: '*', providers: [wildcard] },
      { model: 'gpt-4o', providers: [exact] },
    ])
    const result = router.route('gpt-4o')
    expect(result.matched).toBe(true)
    expect(result.providers).toEqual([exact])
  })

  it('falls back to defaultProviders when no route matches', () => {
    const backup = fakeProvider('backup')
    const router = new Router([{ model: 'gpt-4o', providers: [fakeProvider('a')] }], {
      defaultProviders: [backup],
    })
    expect(router.route('claude-4')).toEqual({
      providers: [backup],
      matched: false,
      viaDefault: true,
    })
  })

  it('prefers the wildcard route over defaultProviders', () => {
    const wildcard = fakeProvider('wildcard')
    const backup = fakeProvider('backup')
    const router = new Router([{ model: '*', providers: [wildcard] }], {
      defaultProviders: [backup],
    })
    const result = router.route('anything-else')
    expect(result.viaDefault).toBe(false)
    expect(result.providers).toEqual([wildcard])
  })

  it('throws RouterError when nothing matches', () => {
    const router = new Router([{ model: 'gpt-4o', providers: [fakeProvider('a')] }])
    expect(() => router.route('claude-4')).toThrow(RouterError)
    expect(() => router.route('claude-4')).toThrow('no route configured for model "claude-4"')
  })

  it('the first exact route wins when models repeat', () => {
    const first = fakeProvider('first')
    const second = fakeProvider('second')
    const router = new Router([
      { model: 'gpt-4o', providers: [first] },
      { model: 'gpt-4o', providers: [second] },
    ])
    expect(router.route('gpt-4o').providers).toEqual([first])
  })

  it('returns a copy of the provider chain', () => {
    const a = fakeProvider('a')
    const router = new Router([{ model: 'gpt-4o', providers: [a] }])
    const result = router.route('gpt-4o')
    result.providers.length = 0
    expect(router.route('gpt-4o').providers).toEqual([a])
  })

  it('throws RouterError for an empty model', () => {
    const router = new Router([{ model: 'gpt-4o', providers: [fakeProvider('a')] }])
    expect(() => router.route('')).toThrow(RouterError)
  })

  it('rejects invalid constructor input', () => {
    expect(() => new Router('nope' as unknown as never)).toThrow(TypeError)
    expect(() => new Router([{ model: '', providers: [fakeProvider('a')] }])).toThrow(TypeError)
    expect(() => new Router([{ model: 'm', providers: [] }])).toThrow(TypeError)
    expect(
      () => new Router([{ model: 'm', providers: [{ name: 'x' } as unknown as LLMProvider] }])
    ).toThrow(TypeError)
    expect(
      () => new Router([{ model: 'm', providers: [fakeProvider('a')] }], { defaultProviders: [] })
    ).toThrow(TypeError)
  })
})
