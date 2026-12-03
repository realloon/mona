import type { QQTokenManager } from "./auth.ts";
import type { QQApiClient } from "./client.ts";
import {
  Intents,
  OpCode,
  type GatewayEventMap,
  type GatewayPayload,
  type HelloEventData,
  type ReadyEventData,
} from "./types.ts";

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (event: { data: unknown }) => void): void;
  addEventListener(
    type: "close",
    listener: (event: { code: number; reason: string }) => void,
  ): void;
  addEventListener(type: "error", listener: (event: unknown) => void): void;
}

export interface QQGatewayLogger {
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

export interface QQGatewayOptions {
  tokenManager: QQTokenManager;
  apiClient: QQApiClient;
  intents?: number;
  shard?: [number, number];
  logger?: QQGatewayLogger;
  createWebSocket?: (url: string) => WebSocketLike;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
}

type EventHandler<T> = (data: T, payload: GatewayPayload<T>) => void | Promise<void>;

const WS_OPEN = 1;

const FATAL_CLOSE_CODES: Record<number, string> = {
  4004: "Authentication failed (check QQ_APP_ID / QQ_APP_SECRET)",
  4010: "Invalid shard configuration",
  4011: "Sharding required",
  4012: "Invalid API version",
  4013: "Invalid intents",
  4014: "Disallowed intents (check bot permissions on QQ Open Platform)",
  4914: "Bot is offline or not yet available in this environment",
  4915: "Bot is banned",
};

const defaultLogger: QQGatewayLogger = {
  debug: () => {},
  info: (msg, meta) => (meta !== undefined ? console.log(msg, meta) : console.log(msg)),
  warn: (msg, meta) => (meta !== undefined ? console.warn(msg, meta) : console.warn(msg)),
  error: (msg, meta) => (meta !== undefined ? console.error(msg, meta) : console.error(msg)),
};

export class QQGateway {
  private readonly tokenManager: QQTokenManager;
  private readonly apiClient: QQApiClient;
  private readonly intents: number;
  private readonly shard: [number, number];
  private readonly logger: QQGatewayLogger;
  private readonly createWebSocket: (url: string) => WebSocketLike;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;

  private readonly listeners = new Map<string, Set<EventHandler<unknown>>>();

  private ws: WebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private sessionId: string | null = null;
  private lastSeq: number | null = null;
  private awaitingHeartbeatAck = false;
  private reconnectAttempt = 0;
  private stopped = true;

  constructor(options: QQGatewayOptions) {
    this.tokenManager = options.tokenManager;
    this.apiClient = options.apiClient;
    this.intents = options.intents ?? Intents.GROUP_AND_C2C_EVENT;
    this.shard = options.shard ?? [0, 1];
    this.logger = options.logger ?? defaultLogger;
    this.createWebSocket = options.createWebSocket ?? ((url) => new WebSocket(url));
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30_000;
  }

  on<K extends keyof GatewayEventMap>(
    event: K,
    handler: EventHandler<GatewayEventMap[K]>,
  ): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = handler as EventHandler<unknown>;
    set.add(wrapped);
    return () => {
      set.delete(wrapped);
    };
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, "Client shutting down");
      } catch {
        // Ignore close errors during shutdown
      }
      this.ws = null;
    }
    this.logger.info("[gateway] Stopped.");
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;

    this.clearTimers();

    let gatewayUrl: string;
    try {
      gatewayUrl = await this.apiClient.getGatewayUrl();
    } catch (err) {
      this.logger.error("[gateway] Failed to fetch gateway URL", err);
      this.scheduleReconnect();
      return;
    }

    if (this.stopped) return;

    this.logger.info(`[gateway] Connecting to ${gatewayUrl}`);
    const ws = this.createWebSocket(gatewayUrl);
    this.ws = ws;

    ws.addEventListener("open", () => {
      this.logger.debug("[gateway] WebSocket open");
    });

    ws.addEventListener("message", (event) => {
      void this.handleRawMessage(ws, event.data);
    });

    ws.addEventListener("error", (event) => {
      this.logger.error("[gateway] WebSocket error", event);
    });

    ws.addEventListener("close", (event) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.clearHeartbeat();

      if (this.stopped) return;

      const fatalReason = FATAL_CLOSE_CODES[event.code];
      if (fatalReason) {
        this.logger.error(
          `[gateway] Closed with fatal code ${event.code}: ${fatalReason} (reason="${event.reason}")`,
        );
        this.stopped = true;
        return;
      }

      if (event.code === 4009) {
        this.sessionId = null;
        this.lastSeq = null;
      }

      this.logger.warn(
        `[gateway] Closed (code=${event.code}, reason="${event.reason}"). Reconnecting...`,
      );
      this.scheduleReconnect();
    });
  }

  private async handleRawMessage(ws: WebSocketLike, rawData: unknown): Promise<void> {
    if (this.ws !== ws) return;

    const text =
      typeof rawData === "string"
        ? rawData
        : rawData instanceof ArrayBuffer
          ? new TextDecoder().decode(rawData)
          : String(rawData);

    let payload: GatewayPayload;
    try {
      payload = JSON.parse(text) as GatewayPayload;
    } catch (err) {
      this.logger.error("[gateway] Failed to parse payload JSON", { text, err });
      return;
    }

    if (typeof payload.s === "number") {
      this.lastSeq = payload.s;
    }

    switch (payload.op) {
      case OpCode.HELLO: {
        const data = payload.d as HelloEventData | undefined;
        const intervalMs = data?.heartbeat_interval ?? 45_000;
        this.logger.debug(`[gateway] HELLO received (heartbeat=${intervalMs}ms)`);
        this.startHeartbeat(ws, intervalMs);
        await this.identifyOrResume(ws);
        break;
      }

      case OpCode.HEARTBEAT: {
        this.sendHeartbeat(ws);
        break;
      }

      case OpCode.HEARTBEAT_ACK: {
        this.awaitingHeartbeatAck = false;
        this.logger.debug("[gateway] HEARTBEAT_ACK received");
        break;
      }

      case OpCode.DISPATCH: {
        this.handleDispatch(payload);
        break;
      }

      case OpCode.RECONNECT: {
        this.logger.warn("[gateway] Server requested RECONNECT");
        ws.close(4000, "Server requested reconnect");
        break;
      }

      case OpCode.INVALID_SESSION: {
        const resumable = payload.d === true;
        this.logger.warn(`[gateway] INVALID_SESSION (resumable=${resumable})`);
        if (!resumable) {
          this.sessionId = null;
          this.lastSeq = null;
        }
        ws.close(4000, "Invalid session");
        break;
      }

      default: {
        this.logger.debug(`[gateway] Unhandled op=${payload.op}`, payload);
      }
    }
  }

  private async identifyOrResume(ws: WebSocketLike): Promise<void> {
    let token: string;
    try {
      token = await this.tokenManager.getAccessToken();
    } catch (err) {
      this.logger.error("[gateway] Failed to get access token for handshake", err);
      ws.close(4000, "Failed to get access token");
      return;
    }

    if (this.ws !== ws || ws.readyState !== WS_OPEN) return;

    if (this.sessionId && this.lastSeq !== null) {
      this.logger.info(`[gateway] Resuming session ${this.sessionId} at seq=${this.lastSeq}`);
      this.sendJson(ws, {
        op: OpCode.RESUME,
        d: {
          token: `QQBot ${token}`,
          session_id: this.sessionId,
          seq: this.lastSeq,
        },
      });
      return;
    }

    this.logger.info(`[gateway] Identifying (intents=${this.intents}, shard=${JSON.stringify(this.shard)})`);
    this.sendJson(ws, {
      op: OpCode.IDENTIFY,
      d: {
        token: `QQBot ${token}`,
        intents: this.intents,
        shard: this.shard,
        properties: {
          $os: process.platform,
          $browser: "mona",
          $device: "mona",
        },
      },
    });
  }

  private handleDispatch(payload: GatewayPayload): void {
    const eventType = payload.t;
    if (!eventType) return;

    if (eventType === "READY") {
      const ready = payload.d as ReadyEventData;
      this.sessionId = ready.session_id;
      this.reconnectAttempt = 0;
      this.logger.info(
        `[gateway] READY as ${ready.user.username} (${ready.user.id}), session=${ready.session_id}`,
      );
    } else if (eventType === "RESUMED") {
      this.reconnectAttempt = 0;
      this.logger.info("[gateway] Session RESUMED");
    }

    const handlers = this.listeners.get(eventType);
    if (!handlers || handlers.size === 0) {
      this.logger.debug(`[gateway] Unhandled dispatch event: ${eventType}`);
      return;
    }

    for (const handler of handlers) {
      Promise.resolve(handler(payload.d, payload)).catch((err) => {
        this.logger.error(`[gateway] Error in handler for ${eventType}`, err);
      });
    }
  }

  private startHeartbeat(ws: WebSocketLike, intervalMs: number): void {
    this.clearHeartbeat();
    this.awaitingHeartbeatAck = false;

    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WS_OPEN) return;

      if (this.awaitingHeartbeatAck) {
        this.logger.warn("[gateway] Heartbeat ACK timed out; reconnecting...");
        ws.close(4000, "Heartbeat ACK timeout");
        return;
      }

      this.awaitingHeartbeatAck = true;
      this.sendHeartbeat(ws);
    }, intervalMs);
  }

  private sendHeartbeat(ws: WebSocketLike): void {
    this.logger.debug(`[gateway] Sending HEARTBEAT (seq=${this.lastSeq})`);
    this.sendJson(ws, {
      op: OpCode.HEARTBEAT,
      d: this.lastSeq,
    });
  }

  private sendJson(ws: WebSocketLike, payload: GatewayPayload): void {
    if (ws.readyState !== WS_OPEN) return;
    ws.send(JSON.stringify(payload));
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;

    const delay = Math.min(
      this.reconnectBaseDelayMs * 2 ** this.reconnectAttempt,
      this.reconnectMaxDelayMs,
    );
    this.reconnectAttempt += 1;
    this.logger.info(`[gateway] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempt})`);

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private clearHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
