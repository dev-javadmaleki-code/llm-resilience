import { ProviderError } from './types.js'

/** Thrown when an operation exceeds its time budget. */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TimeoutError'
  }
}

/**
 * Races a promise (or a lazy promise factory) against a timer.
 *
 * - The timer is **always** cleared, whether the operation settles first,
 *   times out, or is aborted — no lingering handles.
 * - The function form defers creating the promise until `withTimeout` runs.
 * - An optional `AbortSignal` rejects with `ProviderError.canceled()` as soon
 *   as it aborts, before the timer fires.
 *
 * @example
 * ```ts
 * const response = await withTimeout(
 *   () => provider.complete(request),
 *   30_000,
 *   'openai',
 * )
 * ```
 */
export async function withTimeout<T>(
  promise: Promise<T> | (() => Promise<T>),
  ms: number,
  label?: string,
  signal?: AbortSignal
): Promise<T> {
  if (!Number.isFinite(ms) || ms < 0) {
    throw new TypeError(`ms must be a finite number >= 0, received ${ms}`)
  }
  const source = typeof promise === 'function' ? promise() : promise
  return new Promise<T>((resolve, reject) => {
    let settled = false

    const settle = (action: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      action()
    }

    const timer = setTimeout(
      () =>
        settle(() => {
          reject(
            new TimeoutError(
              label ? `${label} timed out after ${ms}ms` : `operation timed out after ${ms}ms`
            )
          )
        }),
      ms
    )

    const onAbort = (): void =>
      settle(() => {
        reject(ProviderError.canceled(label ? `${label} was canceled` : 'operation was canceled'))
      })

    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    source.then(
      (value) => settle(() => resolve(value)),
      (err) => settle(() => reject(err))
    )
  })
}
