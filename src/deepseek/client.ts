import type {
  CreateTtsRequest,
  WebFetchRequest,
  WebFetchResponse,
  WebSearchRequest,
  WebSearchResponse,
} from "./types.ts";

export interface DeepSeekClientOptions {
  apiKey: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEEPSEEK_API_BASE_URL = "https://api.deepseek.com";

interface RawErrorPayload {
  error?: {
    message?: string;
    type?: string;
    code?: string | null;
  };
  message?: string;
}

export class DeepSeekApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly type?: string;
  readonly requestId?: string;
  readonly body: string;

  constructor(options: {
    message: string;
    status: number;
    code?: string;
    type?: string;
    requestId?: string;
    body: string;
  }) {
    super(options.message);
    this.name = "DeepSeekApiError";
    this.status = options.status;
    this.code = options.code;
    this.type = options.type;
    this.requestId = options.requestId;
    this.body = options.body;
  }
}

export class DeepSeekClient {
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: DeepSeekClientOptions) {
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async synthesizeSpeech(
    params: CreateTtsRequest,
    options?: { signal?: AbortSignal },
  ): Promise<Uint8Array> {
    const payload: CreateTtsRequest = {
      text: params.text,
      voice_id: params.voice_id ?? "stella",
      format: params.format ?? "pcm",
      filter_markdown: params.filter_markdown ?? true,
    };

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const response = await this.fetchFn(`${DEEPSEEK_API_BASE_URL}/v1/tools/tts`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
      signal,
    });

    if (!response.ok) {
      const text = await response.text();
      const requestId = response.headers.get("x-request-id") ?? undefined;
      let errObj: RawErrorPayload = {};
      try {
        errObj = JSON.parse(text) as RawErrorPayload;
      } catch {
        // Non-JSON error body
      }
      const code = errObj.error?.code ?? undefined;
      const type = errObj.error?.type ?? undefined;
      const detail = errObj.error?.message ?? errObj.message ?? text;
      const reqSuffix = requestId ? `, requestId=${requestId}` : "";
      throw new DeepSeekApiError({
        message: `DeepSeek API POST /v1/tools/tts failed (HTTP ${response.status}, code=${code ?? "unknown"}${reqSuffix}): ${detail}`,
        status: response.status,
        code,
        type,
        requestId,
        body: text,
      });
    }

    return new Uint8Array(await response.arrayBuffer());
  }

  async searchWeb(
    params: WebSearchRequest,
    options?: { signal?: AbortSignal },
  ): Promise<WebSearchResponse> {
    const parsed = await this.postJson<unknown>("/v1/tools/search", params, options);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !Array.isArray((parsed as { results?: unknown }).results)
    ) {
      throw new Error("DeepSeek API POST /v1/tools/search response did not include results array");
    }
    return parsed as WebSearchResponse;
  }

  async fetchWeb(
    params: WebFetchRequest,
    options?: { signal?: AbortSignal },
  ): Promise<WebFetchResponse> {
    const parsed = await this.postJson<unknown>("/v1/tools/fetch", params, options);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      typeof (parsed as { content?: unknown }).content !== "string"
    ) {
      throw new Error("DeepSeek API POST /v1/tools/fetch response did not include content string");
    }
    return parsed as WebFetchResponse;
  }

  private async postJson<T>(
    path: string,
    payload: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<T> {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const response = await this.fetchFn(`${DEEPSEEK_API_BASE_URL}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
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
          throw new DeepSeekApiError({
            message: `DeepSeek API POST ${path} failed (HTTP ${response.status}): ${text}`,
            status: response.status,
            requestId,
            body: text,
          });
        }
        throw new Error(`DeepSeek API POST ${path} returned non-JSON body: ${text}`);
      }
    }

    if (!response.ok) {
      const errObj = (parsed ?? {}) as RawErrorPayload;
      const code = errObj.error?.code ?? undefined;
      const type = errObj.error?.type ?? undefined;
      const detail = errObj.error?.message ?? errObj.message ?? text;
      const reqSuffix = requestId ? `, requestId=${requestId}` : "";
      throw new DeepSeekApiError({
        message: `DeepSeek API POST ${path} failed (HTTP ${response.status}, code=${code ?? "unknown"}${reqSuffix}): ${detail}`,
        status: response.status,
        code,
        type,
        requestId,
        body: text,
      });
    }

    return parsed as T;
  }
}
