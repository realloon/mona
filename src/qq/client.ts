import type { QQTokenManager } from "./auth.ts";
import type { QQGatewayLogger } from "./gateway.ts";
import {
  DEFAULT_QQ_RETRY_DELAYS_MS,
  DEFAULT_QQ_TIMEOUT_MS,
  fetchWithRetry,
} from "./http.ts";
import type {
  CreatePanelRequest,
  GatewayUrlResponse,
  ListPanelsResponse,
  PanelRecord,
  PanelScope,
  SendC2CMarkdownPayload,
  SendC2CMediaPayload,
  SendC2CMediaRequest,
  SendC2CMessageRequest,
  SendC2CMessageResponse,
  UpdatePanelRequest,
  UploadC2CMediaRequest,
  UploadC2CMediaResponse,
} from "./types.ts";

export interface QQApiClientOptions {
  tokenManager: QQTokenManager;
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
  logger?: Pick<QQGatewayLogger, "warn">;
  fetchFn?: typeof fetch;
}

const QQ_API_BASE_URL = "https://api.bot.qq.com";

interface RawApiError {
  code?: number;
  err_code?: number;
  message?: string;
}

export class QQApiError extends Error {
  readonly status: number;
  readonly apiCode?: number;
  readonly traceId?: string;
  readonly body: string;

  constructor(options: {
    message: string;
    status: number;
    apiCode?: number;
    traceId?: string;
    body: string;
  }) {
    super(options.message);
    this.name = "QQApiError";
    this.status = options.status;
    this.apiCode = options.apiCode;
    this.traceId = options.traceId;
    this.body = options.body;
  }
}

export class QQApiClient {
  private readonly tokenManager: QQTokenManager;
  private readonly timeoutMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly logger?: Pick<QQGatewayLogger, "warn">;
  private readonly fetchFn: typeof fetch;

  constructor(options: QQApiClientOptions) {
    this.tokenManager = options.tokenManager;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_QQ_TIMEOUT_MS;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_QQ_RETRY_DELAYS_MS;
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async getGatewayUrl(): Promise<string> {
    const res = await this.request<GatewayUrlResponse>("GET", "/gateway");
    if (!res.url) {
      throw new Error("QQ /gateway response did not include a WebSocket url");
    }
    return res.url;
  }

  async sendC2CMessage(
    openid: string,
    params: SendC2CMessageRequest,
  ): Promise<SendC2CMessageResponse> {
    const payload: SendC2CMarkdownPayload = {
      msg_type: 2,
      markdown: { content: params.content },
      ...(params.msg_id !== undefined
        ? { msg_id: params.msg_id, msg_seq: params.msg_seq ?? 1 }
        : params.msg_seq !== undefined
          ? { msg_seq: params.msg_seq }
          : {}),
      ...(params.event_id !== undefined ? { event_id: params.event_id } : {}),
    };

    return this.request<SendC2CMessageResponse>(
      "POST",
      `/v2/users/${encodeURIComponent(openid)}/messages`,
      payload,
    );
  }

  async uploadC2CMedia(
    openid: string,
    params: UploadC2CMediaRequest,
  ): Promise<UploadC2CMediaResponse> {
    const res = await this.request<UploadC2CMediaResponse>(
      "POST",
      `/v2/users/${encodeURIComponent(openid)}/files`,
      params,
    );
    if (!res.file_info) {
      throw new Error("QQ /files response did not include file_info");
    }
    return res;
  }

  async sendC2CMediaMessage(
    openid: string,
    params: SendC2CMediaRequest,
  ): Promise<SendC2CMessageResponse> {
    const payload: SendC2CMediaPayload = {
      msg_type: 7,
      media: { file_info: params.file_info },
      ...(params.msg_id !== undefined
        ? { msg_id: params.msg_id, msg_seq: params.msg_seq ?? 1 }
        : params.msg_seq !== undefined
          ? { msg_seq: params.msg_seq }
          : {}),
      ...(params.event_id !== undefined ? { event_id: params.event_id } : {}),
    };

    return this.request<SendC2CMessageResponse>(
      "POST",
      `/v2/users/${encodeURIComponent(openid)}/messages`,
      payload,
    );
  }

  async listPanels(scope: PanelScope, limit = 20): Promise<PanelRecord[]> {
    const res = await this.request<ListPanelsResponse>(
      "GET",
      `/v2/panels?scope=${encodeURIComponent(scope)}&limit=${limit}`,
    );
    return Array.isArray(res?.records) ? res.records : [];
  }

  async createPanel(params: CreatePanelRequest): Promise<PanelRecord> {
    return this.request<PanelRecord>("POST", "/v2/panels", params);
  }

  async updatePanel(panelId: string, params: UpdatePanelRequest): Promise<PanelRecord> {
    return this.request<PanelRecord>(
      "PUT",
      `/v2/panels/${encodeURIComponent(panelId)}`,
      params,
    );
  }

  private async request<T>(
    method: "GET" | "POST" | "PUT",
    path: string,
    body?: unknown,
    retried = false,
  ): Promise<T> {
    const token = await this.tokenManager.getAccessToken();
    const url = `${QQ_API_BASE_URL}${path}`;

    const headers: Record<string, string> = {
      Authorization: `QQBot ${token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json; charset=utf-8";
    }

    const response = await fetchWithRetry(
      url,
      {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      {
        fetchFn: this.fetchFn,
        timeoutMs: this.timeoutMs,
        retryDelaysMs: this.retryDelaysMs,
        onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
          const reason = error instanceof Error ? error.message : String(error);
          this.logger?.warn(
            `[qq] Transient error on ${method} ${path} (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms: ${reason}`,
          );
        },
      },
    );

    if (response.status === 401 && !retried) {
      this.tokenManager.invalidate();
      return this.request<T>(method, path, body, true);
    }

    const text = await response.text();
    const traceId = response.headers.get("x-tps-trace-id") ?? undefined;

    let parsed: unknown;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        if (!response.ok) {
          throw new QQApiError({
            message: `QQ API ${method} ${path} failed (HTTP ${response.status}): ${text}`,
            status: response.status,
            traceId,
            body: text,
          });
        }
        throw new Error(`QQ API ${method} ${path} returned non-JSON body: ${text}`);
      }
    }

    if (!response.ok) {
      const errObj = (parsed ?? {}) as RawApiError;
      const apiCode = errObj.err_code ?? errObj.code;
      const detail = errObj.message ?? text;
      const traceSuffix = traceId ? `, traceId=${traceId}` : "";
      throw new QQApiError({
        message: `QQ API ${method} ${path} failed (HTTP ${response.status}, code=${apiCode ?? "unknown"}${traceSuffix}): ${detail}`,
        status: response.status,
        apiCode,
        traceId,
        body: text,
      });
    }

    return parsed as T;
  }
}
