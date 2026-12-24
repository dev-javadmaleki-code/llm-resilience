/**
 * Transport abstraction.
 *
 * Adapters speak HTTP through this narrow fetch-like interface so that tests
 * inject deterministic mock transports and **never touch the network**. The
 * default {@link fetchTransport} delegates to native `fetch` (Node >= 18) —
 * which structurally satisfies {@link TransportResponse} — so there are zero
 * runtime dependencies.
 */

export interface TransportRequest {
  url: string
  method: 'POST'
  headers: Record<string, string>
  body: string
  signal?: AbortSignal
}

/** Minimal Response-shaped interface (native `Response` satisfies it). */
export interface TransportResponse {
  status: number
  ok: boolean
  headers: { get(name: string): string | null }
  text(): Promise<string>
}

export type Transport = (request: TransportRequest) => Promise<TransportResponse>

export const fetchTransport: Transport = async (request) =>
  fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: request.signal,
  })
