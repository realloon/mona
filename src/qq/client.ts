import type { QQTokenManager } from "./auth.ts";
import { qqFetch, type QQHttpOptions } from "./http.ts";
import type {
  C2CReplyRef, CreatePanelRequest, PanelRecord, PanelScope, SendC2CMediaRequest,
  SendC2CMessageRequest, SendC2CMessageResponse, UpdatePanelRequest, UploadC2CMediaRequest, UploadC2CMediaResponse,
} from "./types.ts";

export interface QQApiClientOptions extends QQHttpOptions { tokenManager: QQTokenManager; }

export class QQApiError extends Error {
  readonly status: number;
  readonly apiCode?: number;
  readonly traceId?: string;
  readonly body: string;

  constructor(opts: { message: string; status: number; apiCode?: number; traceId?: string; body: string }) {
    super(opts.message);
    this.name = "QQApiError";
    this.status = opts.status;
    this.apiCode = opts.apiCode;
    this.traceId = opts.traceId;
    this.body = opts.body;
  }
}

const replyRef = (r: C2CReplyRef) => ({
  ...(r.msg_id !== undefined ? { msg_id: r.msg_id, msg_seq: r.msg_seq ?? 1 } : r.msg_seq !== undefined ? { msg_seq: r.msg_seq } : {}),
  ...(r.event_id !== undefined ? { event_id: r.event_id } : {}),
});

export class QQApiClient {
  constructor(private readonly opts: QQApiClientOptions) {}

  async getGatewayUrl(): Promise<string> {
    const res = await this.request<{ url?: string }>("GET", "/gateway");
    if (!res.url) throw new Error("QQ /gateway response did not include a WebSocket url");
    return res.url;
  }

  sendC2CMessage(openid: string, params: SendC2CMessageRequest): Promise<SendC2CMessageResponse> {
    return this.request("POST", `/v2/users/${encodeURIComponent(openid)}/messages`, {
      msg_type: 2, markdown: { content: params.content }, ...replyRef(params),
    });
  }

  async uploadC2CMedia(openid: string, params: UploadC2CMediaRequest): Promise<UploadC2CMediaResponse> {
    const res = await this.request<UploadC2CMediaResponse>("POST", `/v2/users/${encodeURIComponent(openid)}/files`, params);
    if (!res.file_info) throw new Error("QQ /files response did not include file_info");
    return res;
  }

  sendC2CMediaMessage(openid: string, params: SendC2CMediaRequest): Promise<SendC2CMessageResponse> {
    return this.request("POST", `/v2/users/${encodeURIComponent(openid)}/messages`, {
      msg_type: 7, media: { file_info: params.file_info }, ...replyRef(params),
    });
  }

  async listPanels(scope: PanelScope, limit = 20): Promise<PanelRecord[]> {
    const res = await this.request<{ records?: PanelRecord[] }>("GET", `/v2/panels?scope=${encodeURIComponent(scope)}&limit=${limit}`);
    return Array.isArray(res?.records) ? res.records : [];
  }

  createPanel(params: CreatePanelRequest): Promise<PanelRecord> { return this.request("POST", "/v2/panels", params); }
  updatePanel(panelId: string, params: UpdatePanelRequest): Promise<PanelRecord> {
    return this.request("PUT", `/v2/panels/${encodeURIComponent(panelId)}`, params);
  }

  private async request<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown, retried = false): Promise<T> {
    const token = await this.opts.tokenManager.getAccessToken();
    const response = await qqFetch(
      `https://api.bot.qq.com${path}`,
      {
        method,
        headers: { Authorization: `QQBot ${token}`, ...(body !== undefined ? { "Content-Type": "application/json; charset=utf-8" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      },
      this.opts,
      `${method} ${path}`,
    );

    if (response.status === 401 && !retried) {
      this.opts.tokenManager.invalidate();
      return this.request<T>(method, path, body, true);
    }

    const text = await response.text();
    const traceId = response.headers.get("x-tps-trace-id") ?? undefined;
    let parsed: unknown;
    if (text.length > 0) {
      try { parsed = JSON.parse(text); } catch {
        if (!response.ok) throw new QQApiError({ message: `QQ API ${method} ${path} failed (HTTP ${response.status}): ${text}`, status: response.status, traceId, body: text });
        throw new Error(`QQ API ${method} ${path} returned non-JSON body: ${text}`);
      }
    }
    if (!response.ok) {
      const errObj = (parsed ?? {}) as { code?: number; err_code?: number; message?: string };
      const apiCode = errObj.err_code ?? errObj.code;
      throw new QQApiError({
        message: `QQ API ${method} ${path} failed (HTTP ${response.status}, code=${apiCode ?? "unknown"}${traceId ? `, traceId=${traceId}` : ""}): ${errObj.message ?? text}`,
        status: response.status, apiCode, traceId, body: text,
      });
    }
    return parsed as T;
  }
}
