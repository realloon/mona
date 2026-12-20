import { createLogger, type Logger } from "../logger.ts";
import type { QQTokenManager } from "./auth.ts";
import type { QQApiClient } from "./client.ts";
import { Intents, OpCode, type GatewayEventMap, type GatewayPayload, type HelloEventData, type ReadyEventData } from "./types.ts";

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (event: { code: number; reason: string }) => void): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export interface QQGatewayOptions {
  tokenManager: QQTokenManager;
  apiClient: QQApiClient;
  intents?: number;
  shard?: [number, number];
  logger?: Logger;
  createWebSocket?: (url: string) => WebSocketLike;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  onFatalClose?: (code: number, reason: string) => void;
}

type EventHandler<T> = (data: T, payload: GatewayPayload<T>) => void | Promise<void>;

const WS_OPEN = 1;
const FATAL_CODES: Record<number, string> = {
  4004: "Authentication failed", 4010: "Invalid shard", 4011: "Sharding required",
  4012: "Invalid API version", 4013: "Invalid intents", 4014: "Disallowed intents",
  4914: "Bot offline", 4915: "Bot banned",
};

export class QQGateway {
  private readonly logger: Logger;
  private readonly listeners = new Map<string, Set<EventHandler<unknown>>>();
  private ws: WebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionId: string | null = null;
  private lastSeq: number | null = null;
  private awaitingAck = false;
  private reconnectAttempt = 0;
  private retriedAuth = false;
  private stopped = true;

  constructor(private readonly opts: QQGatewayOptions) {
    this.logger = opts.logger ?? createLogger("info");
  }

  on<K extends keyof GatewayEventMap>(event: K, handler: EventHandler<GatewayEventMap[K]>): () => void {
    const set = this.listeners.get(event) ?? new Set<EventHandler<unknown>>();
    this.listeners.set(event, set);
    const wrapped = handler as EventHandler<unknown>;
    set.add(wrapped);
    return () => { set.delete(wrapped); };
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws) this.hardClose(ws, 1000, "Client shutting down");
    this.logger.debug("[gateway] Stopped.");
  }

  private hardClose(ws: WebSocketLike, code: number, reason: string): void {
    try {
      if (ws.terminate) ws.terminate();
      else ws.close(code, reason);
    } catch {}
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.clearTimers();

    let url: string;
    try { url = await this.opts.apiClient.getGatewayUrl(); } catch (err) {
      this.logger.error("[gateway] Failed to fetch gateway URL", err);
      this.scheduleReconnect();
      return;
    }
    if (this.stopped) return;

    if (this.ws) {
      const prev = this.ws;
      this.ws = null;
      this.hardClose(prev, 4000, "Replacing connection");
    }

    this.logger.debug(`[gateway] Connecting to ${url}`);
    const ws: WebSocketLike = (this.opts.createWebSocket ?? ((u: string): WebSocketLike => new WebSocket(u)))(url);
    this.ws = ws;

    ws.addEventListener("open", () => this.logger.debug("[gateway] WebSocket open"));
    ws.addEventListener("message", (e) => void this.handleMessage(ws, e.data));
    ws.addEventListener("error", (e) => this.logger.error("[gateway] WebSocket error", e));
    ws.addEventListener("close", (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearHeartbeat();
      if (this.stopped) return;

      if (e.code === 4004 && !this.retriedAuth) {
        this.retriedAuth = true;
        this.sessionId = null;
        this.lastSeq = null;
        this.opts.tokenManager.invalidate();
        this.logger.warn("[gateway] Auth failed (4004); refreshing token and retrying once...");
        this.scheduleReconnect();
        return;
      }

      if (FATAL_CODES[e.code]) {
        const msg = `${FATAL_CODES[e.code]}${e.reason ? ` (${e.reason})` : ""}`;
        this.logger.error(`[gateway] Fatal close ${e.code}: ${msg}`);
        this.stopped = true;
        this.opts.onFatalClose?.(e.code, msg);
        return;
      }
      if (e.code === 4009) { this.sessionId = null; this.lastSeq = null; }
      this.logger.warn(`[gateway] Closed (code=${e.code}, reason="${e.reason}"). Reconnecting...`);
      this.scheduleReconnect();
    });
  }

  private async handleMessage(ws: WebSocketLike, rawData: unknown): Promise<void> {
    if (this.ws !== ws) return;
    const text = typeof rawData === "string" ? rawData : rawData instanceof ArrayBuffer ? new TextDecoder().decode(rawData) : String(rawData);
    let payload: GatewayPayload;
    try { payload = JSON.parse(text) as GatewayPayload; } catch (err) {
      this.logger.error("[gateway] Failed to parse payload JSON", { text, err });
      return;
    }
    if (typeof payload.s === "number") this.lastSeq = payload.s;

    if (payload.op === OpCode.HELLO) {
      this.startHeartbeat(ws, (payload.d as HelloEventData | undefined)?.heartbeat_interval ?? 45_000);
      await this.identifyOrResume(ws);
    } else if (payload.op === OpCode.HEARTBEAT) {
      this.sendJson(ws, { op: OpCode.HEARTBEAT, d: this.lastSeq });
    } else if (payload.op === OpCode.HEARTBEAT_ACK) {
      this.awaitingAck = false;
    } else if (payload.op === OpCode.DISPATCH) {
      this.handleDispatch(payload);
    } else if (payload.op === OpCode.RECONNECT || payload.op === OpCode.INVALID_SESSION) {
      if (payload.op === OpCode.INVALID_SESSION && payload.d !== true) { this.sessionId = null; this.lastSeq = null; }
      this.logger.warn(`[gateway] Server requested reconnect (op=${payload.op})`);
      ws.close(4000, "Reconnect");
    }
  }

  private async identifyOrResume(ws: WebSocketLike): Promise<void> {
    let token: string;
    try { token = await this.opts.tokenManager.getAccessToken(); } catch (err) {
      this.logger.error("[gateway] Failed to get access token for handshake", err);
      ws.close(4000, "Failed to get access token");
      return;
    }
    if (this.ws !== ws || ws.readyState !== WS_OPEN) return;

    if (this.sessionId && this.lastSeq !== null) {
      this.logger.debug(`[gateway] Resuming session ${this.sessionId} at seq=${this.lastSeq}`);
      this.sendJson(ws, { op: OpCode.RESUME, d: { token: `QQBot ${token}`, session_id: this.sessionId, seq: this.lastSeq } });
      return;
    }
    const intents = this.opts.intents ?? Intents.GROUP_AND_C2C_EVENT;
    const shard = this.opts.shard ?? [0, 1];
    this.sendJson(ws, {
      op: OpCode.IDENTIFY,
      d: { token: `QQBot ${token}`, intents, shard, properties: { $os: process.platform, $browser: "mona", $device: "mona" } },
    });
  }

  private handleDispatch(payload: GatewayPayload): void {
    const eventType = payload.t;
    if (!eventType) return;
    if (eventType === "READY") {
      const ready = payload.d as ReadyEventData;
      this.sessionId = ready.session_id;
      this.reconnectAttempt = 0;
      this.retriedAuth = false;
      this.logger.info(`[gateway] Ready as ${ready.user.username}`);
    } else if (eventType === "RESUMED") {
      this.reconnectAttempt = 0;
      this.retriedAuth = false;
      this.logger.info("[gateway] Resumed");
    }
    for (const handler of this.listeners.get(eventType) ?? []) {
      Promise.resolve(handler(payload.d, payload)).catch((err) => this.logger.error(`[gateway] Error in handler for ${eventType}`, err));
    }
  }

  private startHeartbeat(ws: WebSocketLike, intervalMs: number): void {
    this.clearHeartbeat();
    this.awaitingAck = false;
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WS_OPEN) return;
      if (this.awaitingAck) {
        this.logger.warn("[gateway] Heartbeat ACK timed out; reconnecting...");
        this.hardClose(ws, 4000, "Heartbeat ACK timeout");
        return;
      }
      this.awaitingAck = true;
      this.sendJson(ws, { op: OpCode.HEARTBEAT, d: this.lastSeq });
    }, intervalMs);
  }

  private sendJson(ws: WebSocketLike, payload: GatewayPayload): void {
    if (ws.readyState !== WS_OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch (err) {
      this.logger.warn("[gateway] WebSocket send failed", err);
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min((this.opts.reconnectBaseDelayMs ?? 1000) * 2 ** this.reconnectAttempt++, this.opts.reconnectMaxDelayMs ?? 30_000);
    this.logger.info(`[gateway] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempt})`);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; void this.connect(); }, delay);
  }

  private clearHeartbeat(): void { if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; } }
  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }
}
