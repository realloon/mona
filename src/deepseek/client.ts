import type { ToolCall, ToolDefinition } from "../tools/types.ts";
import type {
  CreateResponseRequest,
  CreateTtsRequest,
  ResponseFunctionCallItem,
  ResponseInputItem,
  ResponseObject,
  ResponseOutputMessage,
  UploadedFileObject,
  UploadFileRequest,
  WebFetchRequest,
  WebFetchResponse,
  WebSearchRequest,
  WebSearchResponse,
} from "./types.ts";

export interface DeepSeekClientOptions {
  apiKey: string;
  defaultModel?: string;
  defaultInstructions?: string;
  defaultTools?: readonly ToolDefinition[];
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

export function extractOutputText(response: ResponseObject): string {
  const parts: string[] = [];

  if (Array.isArray(response.output)) {
    for (const item of response.output) {
      if (item.type !== "message") continue;
      const msg = item as ResponseOutputMessage;
      if (!Array.isArray(msg.content)) continue;

      for (const contentPart of msg.content) {
        if (contentPart.type === "output_text" && typeof contentPart.text === "string") {
          parts.push(contentPart.text);
        } else if (contentPart.type === "refusal" && typeof contentPart.refusal === "string") {
          parts.push(contentPart.refusal);
        }
      }
    }
  }

  if (parts.length > 0) {
    return parts.join("").trim();
  }

  if (typeof response.output_text === "string") {
    return response.output_text.trim();
  }

  return "";
}

export function extractFunctionCalls(response: ResponseObject): ToolCall[] {
  if (!Array.isArray(response.output)) {
    return [];
  }

  const calls: ToolCall[] = [];
  for (const item of response.output) {
    if (item.type !== "function_call") continue;
    const fc = item as ResponseFunctionCallItem;
    calls.push({
      callId: fc.call_id ?? "",
      name: fc.name ?? "",
      arguments: fc.arguments ?? "",
    });
  }
  return calls;
}

export class DeepSeekClient {
  private readonly apiKey: string;
  private readonly defaultModel: string;
  private readonly defaultInstructions?: string;
  private readonly defaultTools?: readonly ToolDefinition[];
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: DeepSeekClientOptions) {
    this.apiKey = options.apiKey;
    this.defaultModel = options.defaultModel ?? "deepseek-flash";
    this.defaultInstructions = options.defaultInstructions;
    this.defaultTools = options.defaultTools;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async createResponse(
    params: Omit<CreateResponseRequest, "model"> & { model?: string },
    options?: { signal?: AbortSignal },
  ): Promise<ResponseObject> {
    const payload: CreateResponseRequest = {
      ...params,
      model: params.model ?? this.defaultModel,
      ...(params.instructions === undefined && this.defaultInstructions !== undefined
        ? { instructions: this.defaultInstructions }
        : {}),
      ...(params.tools === undefined && this.defaultTools !== undefined
        ? { tools: this.defaultTools }
        : {}),
    };

    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const response = await this.fetchFn(`${DEEPSEEK_API_BASE_URL}/responses`, {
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
            message: `DeepSeek API POST /responses failed (HTTP ${response.status}): ${text}`,
            status: response.status,
            requestId,
            body: text,
          });
        }
        throw new Error(`DeepSeek API POST /responses returned non-JSON body: ${text}`);
      }
    }

    if (!response.ok) {
      const errObj = (parsed ?? {}) as RawErrorPayload;
      const code = errObj.error?.code ?? undefined;
      const type = errObj.error?.type ?? undefined;
      const detail = errObj.error?.message ?? errObj.message ?? text;
      const reqSuffix = requestId ? `, requestId=${requestId}` : "";
      throw new DeepSeekApiError({
        message: `DeepSeek API POST /responses failed (HTTP ${response.status}, code=${code ?? "unknown"}${reqSuffix}): ${detail}`,
        status: response.status,
        code,
        type,
        requestId,
        body: text,
      });
    }

    const result = parsed as ResponseObject;
    if (result.status === "failed" && result.error) {
      throw new DeepSeekApiError({
        message: `DeepSeek response failed (code=${result.error.code ?? "unknown"}): ${result.error.message}`,
        status: response.status,
        code: result.error.code ?? undefined,
        requestId,
        body: text,
      });
    }

    return result;
  }

  async replyText(
    input: string | ResponseInputItem[],
    options?: {
      model?: string;
      instructions?: string;
      signal?: AbortSignal;
    },
  ): Promise<{ text: string; response: ResponseObject }> {
    const response = await this.createResponse(
      {
        input,
        model: options?.model,
        instructions: options?.instructions,
      },
      { signal: options?.signal },
    );

    return {
      text: extractOutputText(response),
      response,
    };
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

  async uploadFile(
    params: UploadFileRequest,
    options?: { signal?: AbortSignal },
  ): Promise<UploadedFileObject> {
    const form = new FormData();
    // DeepSeek Files API requires `purpose` to appear before `file` in multipart/form-data.
    form.append("purpose", params.purpose);
    const bytes = new Uint8Array(params.data.byteLength);
    bytes.set(params.data);
    form.append("file", new File([bytes], params.filename, { type: params.contentType }));

    const uploadTimeoutMs = Math.max(this.timeoutMs, 120_000);
    const timeoutSignal = AbortSignal.timeout(uploadTimeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([options.signal, timeoutSignal])
      : timeoutSignal;

    const response = await this.fetchFn(`${DEEPSEEK_API_BASE_URL}/files`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: form,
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
            message: `DeepSeek API POST /files failed (HTTP ${response.status}): ${text}`,
            status: response.status,
            requestId,
            body: text,
          });
        }
        throw new Error(`DeepSeek API POST /files returned non-JSON body: ${text}`);
      }
    }

    if (!response.ok) {
      const errObj = (parsed ?? {}) as RawErrorPayload;
      const code = errObj.error?.code ?? undefined;
      const type = errObj.error?.type ?? undefined;
      const detail = errObj.error?.message ?? errObj.message ?? text;
      const reqSuffix = requestId ? `, requestId=${requestId}` : "";
      throw new DeepSeekApiError({
        message: `DeepSeek API POST /files failed (HTTP ${response.status}, code=${code ?? "unknown"}${reqSuffix}): ${detail}`,
        status: response.status,
        code,
        type,
        requestId,
        body: text,
      });
    }

    const uploaded = parsed as UploadedFileObject;
    if (!uploaded?.id) {
      throw new Error(`DeepSeek API POST /files response did not include file id: ${text}`);
    }

    return uploaded;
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
