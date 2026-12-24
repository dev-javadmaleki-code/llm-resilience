/**
 * HTTP classification shared by all provider adapters.
 *
 * Responsibilities:
 * - parse `Retry-After` headers (delay-seconds or HTTP-date) into milliseconds;
 * - map HTTP statuses onto the error taxonomy (`RateLimitError` for 429 with
 *   the capped hint, `RetryableHttpError` / `ProviderHttpError` otherwise);
 * - map transport-level rejections (`TypeError` from `fetch`, `AbortError`)
 *   onto typed errors;
 * - parse response bodies once, with protocol-error detection.
 *
 * Default retryable statuses: 408, 425, 429, 500, 502, 503, 504, 529.
 * 400/401/403/404 are intentionally non-retryable (see README).
 */
import {
  LlmResilienceError,
  NetworkError,
  ProviderHttpError,
  ProviderProtocolError,
  RateLimitError,
  RequestAbortedError,
  RetryableHttpError,
  truncate,
} from '../core/errors.js'
import { DEFAULT_RETRYABLE_STATUSES } from '../core/retry.js'
import type { TimeSource } from '../core/time.js'
import { defaultTimeSource } from '../core/time.js'
import type { Transport } from './transport.js'

export interface ClassificationOptions {
  /** Statuses treated as retryable. Defaults to {@link DEFAULT_RETRYABLE_STATUSES}. */
  retryableStatuses?: readonly number[]
  /** Cap for server-provided Retry-After hints (ms). Default 60000. */
  maxRetryAfterMs?: number
  time?: TimeSource
}

/**
 * Parse a `Retry-After` header value into milliseconds.
 * - `120`          → 120000 ms (delay-seconds, per RFC 7231)
 * - HTTP-date      → `date - now` in ms (0 when in the past)
 * - missing/invalid → `null` (no hint; caller falls back to backoff)
 *
 * Date parsing is restricted to the IMF-fixdate shape (`Wed, 21 Oct 2015
 * ...`) so that lenient engine date parsing (which accepts `"1.5"` as a
 * date) cannot misclassify malformed values.
 */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null) return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10) * 1000
  }
  if (!/^[A-Za-z]{3}, /.test(trimmed)) return null
  const parsed = Date.parse(trimmed)
  if (Number.isNaN(parsed)) return null
  return Math.max(0, parsed - now)
}

export function isRetryableStatus(
  status: number,
  retryableStatuses: readonly number[] = DEFAULT_RETRYABLE_STATUSES
): boolean {
  return retryableStatuses.includes(status)
}

/**
 * Map a non-2xx HTTP response onto the typed error taxonomy.
 * The (truncated) body is attached for diagnostics.
 */
export function httpErrorFromResponse(
  status: number,
  retryAfterHeader: string | null,
  bodyText: string,
  options: ClassificationOptions = {}
): LlmResilienceError {
  const retryableStatuses = options.retryableStatuses ?? DEFAULT_RETRYABLE_STATUSES
  const now = (options.time ?? defaultTimeSource).now()
  const body = truncate(bodyText, 512)
  if (status === 429) {
    const hint = parseRetryAfter(retryAfterHeader, now)
    const capped = hint === null ? undefined : Math.min(hint, options.maxRetryAfterMs ?? 60_000)
    const summary = summarizeBody(body)
    const suffix = capped !== undefined ? `; retry after ${capped}ms` : ''
    return new RateLimitError(`rate limited by provider (HTTP 429)${summary}${suffix}`, capped)
  }
  const summary = summarizeBody(body)
  if (isRetryableStatus(status, retryableStatuses)) {
    return new RetryableHttpError(`provider error (HTTP ${status})${summary}`, status, body)
  }
  return new ProviderHttpError(`provider error (HTTP ${status})${summary}`, status, body)
}

/** Map a transport-level rejection onto the typed error taxonomy. */
export function classifyTransportError(error: unknown): LlmResilienceError {
  if (error instanceof LlmResilienceError) return error
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new RequestAbortedError('request aborted by signal', { cause: error })
  }
  if (error instanceof Error) {
    return new NetworkError(`transport failure: ${error.message}`, { cause: error })
  }
  return new NetworkError(`transport failure: ${String(error)}`, { cause: error })
}

/** Parse a response body as JSON or raise a typed protocol error. */
export function parseJsonBody(text: string, provider: string): unknown {
  if (text.trim() === '') {
    throw new ProviderProtocolError(`${provider}: empty response body`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch (cause) {
    throw new ProviderProtocolError(
      `${provider}: response body is not valid JSON (${truncate(text, 120)})`,
      { cause }
    )
  }
}

/** Extract a short provider-message summary from a JSON error body, if any. */
function summarizeBody(body: string): string {
  try {
    const parsed = JSON.parse(body) as unknown
    if (parsed !== null && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>
      const error = record.error
      if (error !== null && typeof error === 'object' && error !== undefined) {
        const message = (error as Record<string, unknown>).message
        if (typeof message === 'string' && message !== '') return ` — ${truncate(message, 160)}`
      }
      if (typeof record.message === 'string' && record.message !== '') {
        return ` — ${truncate(record.message, 160)}`
      }
    }
  } catch {
    // Body was not JSON — nothing to summarize.
  }
  return ''
}

export interface JsonCallResult {
  status: number
  ok: boolean
  bodyText: string
  retryAfterHeader: string | null
}

/**
 * POST JSON through a transport and collect status + body + Retry-After.
 *
 * The transport call is raced against the abort signal: transports are
 * user-injectable and may ignore the signal (a fetch wrapper, a test mock),
 * so a never-settling transport must not hold the caller hostage. When the
 * signal fires, the promise rejects immediately with {@link RequestAbortedError}
 * and the abandoned transport call is left to settle detached.
 */
export async function postJson(
  transport: Transport,
  request: { url: string; headers: Record<string, string>; body: string; signal: AbortSignal }
): Promise<JsonCallResult> {
  let response
  try {
    const call = transport({
      url: request.url,
      method: 'POST',
      headers: request.headers,
      body: request.body,
      signal: request.signal,
    })
    const signal = request.signal
    if (signal.aborted) {
      throw new RequestAbortedError('aborted before request')
    }
    response = await new Promise<Awaited<typeof call>>((resolve, reject) => {
      const onAbort = () => reject(new RequestAbortedError('aborted during request'))
      signal.addEventListener('abort', onAbort, { once: true })
      call.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (error) => {
          signal.removeEventListener('abort', onAbort)
          reject(error)
        }
      )
    })
  } catch (cause) {
    throw classifyTransportError(cause)
  }
  let bodyText: string
  try {
    bodyText = await response.text()
  } catch (cause) {
    throw new NetworkError(`failed reading response body: ${String(cause)}`, { cause })
  }
  return {
    status: response.status,
    ok: response.ok,
    bodyText,
    retryAfterHeader: response.headers.get('retry-after'),
  }
}
