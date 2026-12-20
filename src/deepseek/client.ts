export type TtsVoiceId = "stella" | "tide";
export type TtsFormat = "wav" | "pcm";
export interface CreateTtsRequest { text: string; voice_id?: TtsVoiceId; format?: TtsFormat; filter_markdown?: boolean; }
export interface WebSearchRequest { query: string; count?: number; ori_question?: string; need_content?: boolean; }
export interface WebSearchResultItem { url: string; title?: string; snippet?: string; summary?: string; date?: string | null; }
export interface WebSearchResponse { results: WebSearchResultItem[]; }
export interface WebFetchRequest { url: string; }
export interface WebFetchResponse { content: string; title?: string; }
export interface DeepSeekClientOptions { apiKey: string; timeoutMs?: number; fetchFn?: typeof fetch; }

export class DeepSeekApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly type?: string;
  readonly requestId?: string;
  readonly body: string;

  constructor(opts: { message: string; status: number; code?: string; type?: string; requestId?: string; body: string }) {
    super(opts.message);
    this.name = "DeepSeekApiError";
    this.status = opts.status;
    this.code = opts.code;
    this.type = opts.type;
    this.requestId = opts.requestId;
    this.body = opts.body;
  }
}

export class DeepSeekClient {
  constructor(private readonly opts: DeepSeekClientOptions) {}

  async synthesizeSpeech(params: CreateTtsRequest, options?: { signal?: AbortSignal }): Promise<Uint8Array> {
    const res = await this.post(
      "/v1/tools/tts",
      { text: params.text, voice_id: params.voice_id ?? "stella", format: params.format ?? "pcm", filter_markdown: params.filter_markdown ?? true },
      options?.signal,
    );
    return new Uint8Array(await res.arrayBuffer());
  }

  async searchWeb(params: WebSearchRequest, options?: { signal?: AbortSignal }): Promise<WebSearchResponse> {
    const data = await this.postJson<unknown>("/v1/tools/search", params, options?.signal);
    if (typeof data !== "object" || data === null || !Array.isArray((data as { results?: unknown }).results)) {
      throw new Error("DeepSeek API POST /v1/tools/search response did not include results array");
    }
    return data as WebSearchResponse;
  }

  async fetchWeb(params: WebFetchRequest, options?: { signal?: AbortSignal }): Promise<WebFetchResponse> {
    const data = await this.postJson<unknown>("/v1/tools/fetch", params, options?.signal);
    if (typeof data !== "object" || data === null || typeof (data as { content?: unknown }).content !== "string") {
      throw new Error("DeepSeek API POST /v1/tools/fetch response did not include content string");
    }
    return data as WebFetchResponse;
  }

  private async post(path: string, payload: unknown, userSignal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.opts.timeoutMs ?? 60_000);
    const response = await (this.opts.fetchFn ?? fetch)(`https://api.deepseek.com${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: userSignal ? AbortSignal.any([userSignal, timeout]) : timeout,
    });
    if (!response.ok) {
      const text = await response.text();
      const requestId = response.headers.get("x-request-id") ?? undefined;
      let errObj: { error?: { message?: string; type?: string; code?: string | null }; message?: string } = {};
      try { errObj = JSON.parse(text); } catch {}
      const code = errObj.error?.code ?? undefined;
      throw new DeepSeekApiError({
        message: `DeepSeek API POST ${path} failed (HTTP ${response.status}, code=${code ?? "unknown"}${requestId ? `, requestId=${requestId}` : ""}): ${errObj.error?.message ?? errObj.message ?? text}`,
        status: response.status,
        code,
        type: errObj.error?.type,
        requestId,
        body: text,
      });
    }
    return response;
  }

  private async postJson<T>(path: string, payload: unknown, signal?: AbortSignal): Promise<T> {
    const text = await (await this.post(path, payload, signal)).text();
    try {
      return (text ? JSON.parse(text) : undefined) as T;
    } catch {
      throw new Error(`DeepSeek API POST ${path} returned non-JSON body: ${text}`);
    }
  }
}
