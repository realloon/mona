import type { QQGatewayLogger } from "./gateway.ts";

export const DEFAULT_QQ_TIMEOUT_MS = 30_000;
export const DEFAULT_QQ_RETRY_DELAYS_MS: readonly number[] = [150, 400];

const TRANSIENT_CODES = new Set([
  "ECONNRESET", "EPIPE", "ECONNREFUSED", "ETIMEDOUT", "ECONNABORTED",
  "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET", "ConnectionRefused", "ConnectionClosed",
]);
const TRANSIENT_MSG_RE = /socket connection was closed unexpectedly|connection reset|ECONNRESET/i;

export interface QQHttpOptions {
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
  logger?: Pick<QQGatewayLogger, "warn">;
}

export function isTransientNetworkError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { name, code, cause } = err as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  if (name === "AbortError" || name === "TimeoutError") return false;
  const errCode = typeof code === "string" ? code : typeof cause?.code === "string" ? cause.code : undefined;
  return (errCode !== undefined && TRANSIENT_CODES.has(errCode)) || (err instanceof Error && TRANSIENT_MSG_RE.test(err.message));
}

export async function qqFetch(url: string, init: RequestInit, opts: QQHttpOptions, label: string): Promise<Response> {
  const delays = opts.retryDelaysMs ?? DEFAULT_QQ_RETRY_DELAYS_MS;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_QQ_TIMEOUT_MS;
  const fetchFn = opts.fetchFn ?? fetch;
  const maxAttempts = delays.length + 1;

  for (let attempt = 1; ; attempt += 1) {
    const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    try {
      return await fetchFn(url, { ...init, signal });
    } catch (err) {
      if (attempt >= maxAttempts || init.signal?.aborted || !isTransientNetworkError(err)) throw err;
      const delayMs = delays[attempt - 1] ?? 0;
      opts.logger?.warn(`[qq] Transient error on ${label} (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms: ${err instanceof Error ? err.message : String(err)}`);
      if (delayMs > 0) await Bun.sleep(delayMs);
    }
  }
}
