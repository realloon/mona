import type { QQTokenManager } from "./auth.ts";
import type {
  GatewayUrlResponse,
  SendC2CMessageRequest,
  SendC2CMessageResponse,
} from "./types.ts";

export interface QQApiClientOptions {
  apiBaseUrl?: string;
  tokenManager: QQTokenManager;
  fetchFn?: typeof fetch;
}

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
  private readonly apiBaseUrl: string;
  private readonly tokenManager: QQTokenManager;
  private readonly fetchFn: typeof fetch;

  constructor(options: QQApiClientOptions) {
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.bot.qq.com").replace(/\/+$/, "");
    this.tokenManager = options.tokenManager;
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
    return this.request<SendC2CMessageResponse>(
      "POST",
      `/v2/users/${encodeURIComponent(openid)}/messages`,
      {
        msg_type: 0,
        msg_seq: 1,
        ...params,
      },
    );
  }

  private async request<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    retried = false,
  ): Promise<T> {
    const token = await this.tokenManager.getAccessToken();
    const url = `${this.apiBaseUrl}${path}`;

    const headers: Record<string, string> = {
      Authorization: `QQBot ${token}`,
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json; charset=utf-8";
    }

    const response = await this.fetchFn(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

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
