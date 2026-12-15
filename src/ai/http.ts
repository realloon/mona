import { AiApiError } from "./errors.ts";

export interface PostJsonOptions {
  provider: string;
  label: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
  fetchFn: typeof fetch;
  parseError?: (parsed: unknown) => { code?: string; type?: string; detail?: string };
}

export async function postJson<T>(opts: PostJsonOptions): Promise<{ data: T; text: string; status: number; requestId?: string }> {
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;

  const response = await opts.fetchFn(opts.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...opts.headers },
    body: JSON.stringify(opts.body),
    signal,
  });

  const text = await response.text();
  const requestId = response.headers.get("x-request-id") ?? undefined;
  let parsed: unknown;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      if (!response.ok) {
        throw new AiApiError({
          provider: opts.provider,
          message: `${opts.provider} ${opts.label} failed (HTTP ${response.status}): ${text}`,
          status: response.status,
          requestId,
          body: text,
        });
      }
      throw new Error(`${opts.provider} ${opts.label} returned non-JSON body: ${text}`);
    }
  }

  if (!response.ok) {
    const info = opts.parseError?.(parsed) ?? {};
    const detail = info.detail ?? text;
    const reqSuffix = requestId ? `, requestId=${requestId}` : "";
    throw new AiApiError({
      provider: opts.provider,
      message: `${opts.provider} ${opts.label} failed (HTTP ${response.status}, code=${info.code ?? "unknown"}${reqSuffix}): ${detail}`,
      status: response.status,
      code: info.code,
      type: info.type,
      requestId,
      body: text,
    });
  }

  return { data: (parsed ?? {}) as T, text, status: response.status, requestId };
}
