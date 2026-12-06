export const DEFAULT_QQ_TIMEOUT_MS = 30_000;
export const DEFAULT_QQ_RETRY_DELAYS_MS: readonly number[] = [150, 400];

const TRANSIENT_ERROR_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ECONNABORTED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "ConnectionRefused",
  "ConnectionClosed",
]);

const TRANSIENT_ERROR_MESSAGE_RE =
  /socket connection was closed unexpectedly|connection reset|ECONNRESET/i;

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const record = err as { code?: unknown; cause?: unknown };
  if (typeof record.code === "string") return record.code;
  if (typeof record.cause === "object" && record.cause !== null) {
    const causeCode = (record.cause as { code?: unknown }).code;
    if (typeof causeCode === "string") return causeCode;
  }
  return undefined;
}

export function isTransientNetworkError(err: unknown): boolean {
  if (typeof err === "object" && err !== null && "name" in err) {
    const name = (err as { name?: unknown }).name;
    if (name === "AbortError" || name === "TimeoutError") {
      return false;
    }
  }

  const code = extractErrorCode(err);
  if (code !== undefined && TRANSIENT_ERROR_CODES.has(code)) {
    return true;
  }

  if (err instanceof Error && TRANSIENT_ERROR_MESSAGE_RE.test(err.message)) {
    return true;
  }

  return false;
}

export interface FetchRetryInfo {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  error: unknown;
}

export interface FetchWithRetryOptions {
  fetchFn: typeof fetch;
  timeoutMs: number;
  retryDelaysMs: readonly number[];
  onRetry?: (info: FetchRetryInfo) => void;
}

export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: FetchWithRetryOptions,
): Promise<Response> {
  const maxAttempts = options.retryDelaysMs.length + 1;

  for (let attempt = 1; ; attempt += 1) {
    const signal = init.signal
      ? AbortSignal.any([init.signal, AbortSignal.timeout(options.timeoutMs)])
      : AbortSignal.timeout(options.timeoutMs);

    try {
      return await options.fetchFn(url, {
        ...init,
        signal,
      });
    } catch (err) {
      const canRetry =
        attempt < maxAttempts &&
        !init.signal?.aborted &&
        isTransientNetworkError(err);

      if (!canRetry) {
        throw err;
      }

      const delayMs = options.retryDelaysMs[attempt - 1] ?? 0;
      options.onRetry?.({ attempt, maxAttempts, delayMs, error: err });
      if (delayMs > 0) {
        await Bun.sleep(delayMs);
      }
    }
  }
}
