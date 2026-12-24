import { afterEach, describe, expect, it, vi } from 'vitest'
import { TimeoutError, withTimeout } from '../../src/timeout.js'

afterEach(() => {
  vi.useRealTimers()
})

describe('withTimeout', () => {
  it('resolves with the value when the operation beats the timer', async () => {
    const result = await withTimeout(Promise.resolve('fast'), 10_000)
    expect(result).toBe('fast')
  })

  it('rejects with TimeoutError when the timer wins', async () => {
    vi.useFakeTimers()
    const pending = withTimeout(new Promise(() => {}), 1_000, 'provider')
    const assertion = expect(pending).rejects.toThrow(TimeoutError)
    await vi.advanceTimersByTimeAsync(1_000)
    await assertion
  })

  it('the TimeoutError message includes the label and budget', async () => {
    vi.useFakeTimers()
    const pending = withTimeout(new Promise(() => {}), 2_500, 'provider "openai"')
    const assertion = expect(pending).rejects.toThrow('provider "openai" timed out after 2500ms')
    await vi.advanceTimersByTimeAsync(2_500)
    await assertion
  })

  it('rejects with a generic message when no label is given', async () => {
    vi.useFakeTimers()
    const pending = withTimeout(new Promise(() => {}), 100)
    const assertion = expect(pending).rejects.toThrow('operation timed out after 100ms')
    await vi.advanceTimersByTimeAsync(100)
    await assertion
  })

  it('clears the timer when the operation resolves (no lingering handles)', async () => {
    vi.useFakeTimers()
    expect(vi.getTimerCount()).toBe(0)
    const result = await withTimeout(Promise.resolve(7), 10_000)
    expect(result).toBe(7)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears the timer when the operation rejects', async () => {
    vi.useFakeTimers()
    const failure = new Error('provider exploded')
    const assertion = expect(withTimeout(Promise.reject(failure), 10_000)).rejects.toBe(failure)
    await assertion
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears the timer when it wins', async () => {
    vi.useFakeTimers()
    const pending = withTimeout(new Promise(() => {}), 50)
    const assertion = expect(pending).rejects.toThrow(TimeoutError)
    await vi.advanceTimersByTimeAsync(50)
    await assertion
    expect(vi.getTimerCount()).toBe(0)
  })

  it('supports the lazy function form, invoking it exactly once', async () => {
    vi.useFakeTimers()
    const factory = vi.fn(async () => 'lazy value')
    const result = await withTimeout(factory, 10_000)
    expect(result).toBe('lazy value')
    expect(factory).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('the function form is subject to the timeout too', async () => {
    vi.useFakeTimers()
    const factory = vi.fn(async () => new Promise<string>(() => {}))
    const pending = withTimeout(factory, 250, 'slow provider')
    const assertion = expect(pending).rejects.toThrow(TimeoutError)
    await vi.advanceTimersByTimeAsync(250)
    await assertion
    expect(factory).toHaveBeenCalledTimes(1)
  })

  it('propagates the operation rejection unchanged', async () => {
    const failure = new Error('boom')
    await expect(withTimeout(Promise.reject(failure), 10_000)).rejects.toBe(failure)
  })

  it('rejects with ProviderError.canceled when the signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(
      withTimeout(new Promise(() => {}), 10_000, 'op', controller.signal)
    ).rejects.toMatchObject({ code: 'canceled', retryable: false })
  })

  it('rejects with ProviderError.canceled when the signal aborts mid-wait', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const pending = withTimeout(new Promise(() => {}), 10_000, 'op', controller.signal)
    const assertion = expect(pending).rejects.toMatchObject({
      code: 'canceled',
      message: 'op was canceled',
    })
    controller.abort()
    await assertion
    expect(vi.getTimerCount()).toBe(0) // timer cleared on abort
  })

  it('a pending timeout does not resolve after an abort wins', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const pending = withTimeout(new Promise(() => {}), 100, 'op', controller.signal)
    const assertion = expect(pending).rejects.toMatchObject({ code: 'canceled' })
    controller.abort()
    await assertion
    await vi.advanceTimersByTimeAsync(10_000) // timer was cleared; nothing changes
  })

  it('validates the timeout budget', async () => {
    await expect(withTimeout(Promise.resolve(1), -1)).rejects.toThrow(TypeError)
    await expect(withTimeout(Promise.resolve(1), Number.NaN)).rejects.toThrow(TypeError)
    await expect(withTimeout(Promise.resolve(1), Number.POSITIVE_INFINITY)).rejects.toThrow(
      TypeError
    )
  })
})
