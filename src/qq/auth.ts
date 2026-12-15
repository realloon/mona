import { qqFetch, type QQHttpOptions } from "./http.ts";

export interface TokenManagerOptions extends QQHttpOptions {
  appId: string;
  appSecret: string;
  refreshBufferMs?: number;
  now?: () => number;
}

export class QQAuthError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) {
    super(message);
    this.name = "QQAuthError";
    this.code = code;
  }
}

export class QQTokenManager {
  private accessToken: string | null = null;
  private expiresAt = 0;
  private inFlight: Promise<string> | null = null;

  constructor(private readonly opts: TokenManagerOptions) {}

  async getAccessToken(): Promise<string> {
    const now = this.opts.now?.() ?? Date.now();
    if (this.accessToken && now + (this.opts.refreshBufferMs ?? 60_000) < this.expiresAt) return this.accessToken;
    return (this.inFlight ??= this.fetchToken().finally(() => { this.inFlight = null; }));
  }

  invalidate(): void {
    this.accessToken = null;
    this.expiresAt = 0;
  }

  private async fetchToken(): Promise<string> {
    const response = await qqFetch(
      "https://api.bot.qq.com/app/getAppAccessToken",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appId: this.opts.appId, clientSecret: this.opts.appSecret }),
      },
      this.opts,
      "access token fetch",
    );

    const text = await response.text();
    let data: { access_token?: string; expires_in?: number | string; code?: number; message?: string };
    try { data = JSON.parse(text); } catch { throw new QQAuthError(`Failed to parse access token response (HTTP ${response.status}): ${text}`); }
    if (!response.ok || (data.code !== undefined && data.code !== 0) || !data.access_token) {
      throw new QQAuthError(`Failed to fetch QQ access token (HTTP ${response.status}, code=${data.code ?? "unknown"}): ${data.message ?? text}`, data.code);
    }

    const sec = Number(data.expires_in);
    this.accessToken = data.access_token;
    this.expiresAt = (this.opts.now?.() ?? Date.now()) + (Number.isFinite(sec) && sec > 0 ? sec * 1000 : 7_200_000);
    return this.accessToken;
  }
}
