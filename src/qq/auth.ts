import type { QQGatewayLogger } from "./gateway.ts";
import {
  DEFAULT_QQ_RETRY_DELAYS_MS,
  DEFAULT_QQ_TIMEOUT_MS,
  fetchWithRetry,
} from "./http.ts";

export interface TokenManagerOptions {
  appId: string;
  appSecret: string;
  refreshBufferMs?: number;
  timeoutMs?: number;
  retryDelaysMs?: readonly number[];
  logger?: Pick<QQGatewayLogger, "warn">;
  fetchFn?: typeof fetch;
  now?: () => number;
}

interface RawTokenResponse {
  access_token?: string;
  expires_in?: number | string;
  code?: number;
  message?: string;
}

const QQ_TOKEN_URL = "https://api.bot.qq.com/app/getAppAccessToken";
const DEFAULT_REFRESH_BUFFER_MS = 60_000;

export class QQAuthError extends Error {
  readonly code?: number;

  constructor(message: string, code?: number) {
    super(message);
    this.name = "QQAuthError";
    this.code = code;
  }
}

export class QQTokenManager {
  private readonly appId: string;
  private readonly appSecret: string;
  private readonly refreshBufferMs: number;
  private readonly timeoutMs: number;
  private readonly retryDelaysMs: readonly number[];
  private readonly logger?: Pick<QQGatewayLogger, "warn">;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;

  private accessToken: string | null = null;
  private expiresAt = 0;
  private inFlight: Promise<string> | null = null;

  constructor(options: TokenManagerOptions) {
    this.appId = options.appId;
    this.appSecret = options.appSecret;
    this.refreshBufferMs = options.refreshBufferMs ?? DEFAULT_REFRESH_BUFFER_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_QQ_TIMEOUT_MS;
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_QQ_RETRY_DELAYS_MS;
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => Date.now());
  }

  async getAccessToken(): Promise<string> {
    if (this.accessToken && this.now() + this.refreshBufferMs < this.expiresAt) {
      return this.accessToken;
    }

    if (!this.inFlight) {
      this.inFlight = this.fetchToken().finally(() => {
        this.inFlight = null;
      });
    }

    return this.inFlight;
  }

  invalidate(): void {
    this.accessToken = null;
    this.expiresAt = 0;
  }

  private async fetchToken(): Promise<string> {
    const response = await fetchWithRetry(
      QQ_TOKEN_URL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          appId: this.appId,
          clientSecret: this.appSecret,
        }),
      },
      {
        fetchFn: this.fetchFn,
        timeoutMs: this.timeoutMs,
        retryDelaysMs: this.retryDelaysMs,
        onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
          const reason = error instanceof Error ? error.message : String(error);
          this.logger?.warn(
            `[qq] Transient error fetching access token (attempt ${attempt}/${maxAttempts}), retrying in ${delayMs}ms: ${reason}`,
          );
        },
      },
    );

    const text = await response.text();
    let data: RawTokenResponse;
    try {
      data = JSON.parse(text) as RawTokenResponse;
    } catch {
      throw new QQAuthError(
        `Failed to parse access token response (HTTP ${response.status}): ${text}`,
      );
    }

    if (!response.ok || (data.code !== undefined && data.code !== 0) || !data.access_token) {
      throw new QQAuthError(
        `Failed to fetch QQ access token (HTTP ${response.status}, code=${data.code ?? "unknown"}): ${data.message ?? text}`,
        data.code,
      );
    }

    const expiresInSeconds = Number(data.expires_in);
    const ttlMs = Number.isFinite(expiresInSeconds) && expiresInSeconds > 0
      ? expiresInSeconds * 1000
      : 7200 * 1000;

    this.accessToken = data.access_token;
    this.expiresAt = this.now() + ttlMs;
    return this.accessToken;
  }
}
