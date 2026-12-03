import { describe, expect, test } from "bun:test";
import { registerC2CChatHandler } from "../src/bot.ts";
import { DeepSeekClient } from "../src/deepseek/client.ts";
import { QQTokenManager } from "../src/qq/auth.ts";
import { QQApiClient } from "../src/qq/client.ts";
import { QQGateway, type QQGatewayLogger, type WebSocketLike } from "../src/qq/gateway.ts";
import { Intents, OpCode } from "../src/qq/types.ts";

class MockWebSocket implements WebSocketLike {
  readyState = 1;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Array<(event: unknown) => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.emit("close", { code, reason });
  }

  addEventListener(type: string, listener: (event: any) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }

  emitJson(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }
}

const silentLogger: QQGatewayLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

describe("QQGateway + C2C DeepSeek chat handler", () => {
  test("completes handshake, calls DeepSeek, and replies once per C2C message", async () => {
    const apiCalls: Array<{ url: string; method: string; body?: unknown }> = [];

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      apiCalls.push({ url, method, body });

      if (url.endsWith("/app/getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      }
      if (url.endsWith("/gateway")) {
        return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      }
      if (url.endsWith("/responses")) {
        return new Response(
          JSON.stringify({
            id: "resp_1",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "你好，有什么可以帮你的？" }],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 12 },
          }),
        );
      }
      if (url.includes("/v2/users/USER_OPENID_1/messages")) {
        return new Response(JSON.stringify({ id: "reply-1", timestamp: "2026-12-04T03:00:00Z" }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const sockets: MockWebSocket[] = [];
    const tokenManager = new QQTokenManager({
      appId: "app-1",
      appSecret: "secret-1",
      fetchFn,
    });
    const apiClient = new QQApiClient({ tokenManager, fetchFn });
    const deepseek = new DeepSeekClient({
      apiKey: "sk-test",
      defaultModel: "deepseek-flash",
      fetchFn,
    });
    const gateway = new QQGateway({
      tokenManager,
      apiClient,
      intents: Intents.GROUP_AND_C2C_EVENT,
      logger: silentLogger,
      createWebSocket: () => {
        const ws = new MockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    registerC2CChatHandler({ gateway, apiClient, deepseek, logger: silentLogger });
    await gateway.start();

    const ws = sockets[0]!;
    expect(ws).toBeDefined();

    ws.emitJson({ op: OpCode.HELLO, d: { heartbeat_interval: 60_000 } });
    await Bun.sleep(10);

    const identify = JSON.parse(ws.sent[0]!);
    expect(identify.op).toBe(OpCode.IDENTIFY);
    expect(identify.d.token).toBe("QQBot test-token");

    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 1,
      t: "READY",
      d: {
        version: 1,
        session_id: "sess-123",
        user: { id: "bot-1", username: "Mona", bot: true },
      },
    });

    const messagePayload = {
      op: OpCode.DISPATCH,
      s: 2,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-abc",
        author: { id: "USER_OPENID_1", user_openid: "USER_OPENID_1" },
        content: "  hello mona  ",
        timestamp: "2026-12-04T03:00:00+08:00",
      },
    };
    ws.emitJson(messagePayload);
    ws.emitJson(messagePayload);

    await Bun.sleep(10);

    const llmCalls = apiCalls.filter((c) => c.url.endsWith("/responses"));
    expect(llmCalls.length).toBe(1);
    expect(llmCalls[0]!.body).toEqual({
      model: "deepseek-flash",
      input: "hello mona",
    });

    const sendCalls = apiCalls.filter((c) => c.url.includes("/v2/users/USER_OPENID_1/messages"));
    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0]!.body).toEqual({
      content: "你好，有什么可以帮你的？",
      msg_type: 0,
      msg_id: "msg-abc",
      msg_seq: 1,
    });

    gateway.stop();
  });

  test("replies with fallback text when DeepSeek request fails", async () => {
    const sentBodies: unknown[] = [];

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      }
      if (url.endsWith("/gateway")) {
        return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      }
      if (url.endsWith("/responses")) {
        return new Response(JSON.stringify({ error: { message: "rate limit" } }), { status: 429 });
      }
      if (url.includes("/v2/users/USER_OPENID_2/messages")) {
        sentBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: "reply-err", timestamp: "2026-12-04T03:00:00Z" }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const sockets: MockWebSocket[] = [];
    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    const apiClient = new QQApiClient({ tokenManager, fetchFn });
    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const gateway = new QQGateway({
      tokenManager,
      apiClient,
      logger: silentLogger,
      createWebSocket: () => {
        const ws = new MockWebSocket();
        sockets.push(ws);
        return ws;
      },
    });

    registerC2CChatHandler({ gateway, apiClient, deepseek, logger: silentLogger });
    await gateway.start();

    const ws = sockets[0]!;
    ws.emitJson({ op: OpCode.HELLO, d: { heartbeat_interval: 60_000 } });
    await Bun.sleep(10);

    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 1,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-err",
        author: { user_openid: "USER_OPENID_2" },
        content: "ping",
        timestamp: "2026-12-04T03:00:00+08:00",
      },
    });

    await Bun.sleep(10);

    expect(sentBodies.length).toBe(1);
    expect((sentBodies[0] as { content: string }).content).toContain("请稍后再试");

    gateway.stop();
  });
});
