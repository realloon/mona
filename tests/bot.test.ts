import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  registerC2CChatHandler,
  runC2CAgentTurn,
  runScheduledJob,
  splitReplyBubbles,
} from "../src/bot.ts";
import type { AppConfig } from "../src/config.ts";
import { DeepSeekClient } from "../src/deepseek/client.ts";
import { ModelRegistry } from "../src/models.ts";
import { QQTokenManager } from "../src/qq/auth.ts";
import { QQApiClient } from "../src/qq/client.ts";
import { QQGateway, type QQGatewayLogger, type WebSocketLike } from "../src/qq/gateway.ts";
import { Intents, OpCode } from "../src/qq/types.ts";
import { ScheduleStore } from "../src/schedule/store.ts";
import { SessionStore } from "../src/session/store.ts";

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

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mona-bot-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeTestRegistry(fetchFn: typeof fetch): ModelRegistry {
  const config: AppConfig = {
    logLevel: "info",
    qq: { appId: "app-1", appSecret: "secret-1" },
    deepseek: { apiKey: "sk-test" },
    providers: {
      deepseek: {
        protocol: "openai-responses",
        baseURL: "https://api.deepseek.com",
        apiKey: "sk-test",
      },
      google: {
        protocol: "google",
        apiKey: "goog-test",
      },
    },
    models: {
      "deepseek-flash": {
        provider: "deepseek",
        model: "deepseek-flash",
      },
      "gemini-flash": {
        provider: "google",
        model: "gemini-2.5-flash",
      },
    },
    defaultModel: "deepseek-flash",
  };
  return new ModelRegistry(config, { fetchFn });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("QQGateway + C2C multi-model chat handler", () => {
  test("preserves byte-identical multi-turn prefix and resets context on /new", async () => {
    const llmRequestBodies: Array<{ model: string; input: unknown[] }> = [];
    const qqReplies: Array<{
      msg_type: number;
      markdown: { content: string };
      msg_id: string;
      msg_seq: number;
      content?: unknown;
    }> = [];
    let turn = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();

      if (url.endsWith("/app/getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      }
      if (url.endsWith("/gateway")) {
        return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      }
      if (url.endsWith("/responses")) {
        turn += 1;
        const parsed = JSON.parse(String(init?.body)) as { model: string; input: unknown[] };
        llmRequestBodies.push(parsed);

        return new Response(
          JSON.stringify({
            id: `resp_${turn}`,
            status: "completed",
            model: "deepseek-flash",
            output: [
              {
                id: `msg_out_${turn}`,
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: `reply-${turn}` }],
              },
            ],
            usage: {
              input_tokens: 10 * turn,
              output_tokens: 5,
              input_tokens_details: { cached_tokens: turn > 1 ? 10 : 0 },
            },
          }),
        );
      }
      if (url.includes("/v2/users/USER_OPENID_1/messages")) {
        const body = JSON.parse(String(init?.body)) as (typeof qqReplies)[number];
        qqReplies.push(body);
        return new Response(
          JSON.stringify({ id: `qq-reply-${qqReplies.length}`, timestamp: "2026-12-04T03:00:00Z" }),
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const sockets: MockWebSocket[] = [];
    const tokenManager = new QQTokenManager({ appId: "app-1", appSecret: "secret-1", fetchFn });
    const apiClient = new QQApiClient({ tokenManager, fetchFn });
    const models = makeTestRegistry(fetchFn);
    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const sessionStore = new SessionStore({ monaHome: await makeTempHome() });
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

    registerC2CChatHandler({
      gateway,
      apiClient,
      models,
      deepseek,
      sessionStore,
      logger: silentLogger,
    });
    await gateway.start();

    const ws = sockets[0]!;
    ws.emitJson({ op: OpCode.HELLO, d: { heartbeat_interval: 60_000 } });
    await Bun.sleep(10);

    const identify = JSON.parse(ws.sent[0]!);
    expect(identify.op).toBe(OpCode.IDENTIFY);

    const msg1 = {
      op: OpCode.DISPATCH,
      s: 1,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-1",
        author: { user_openid: "USER_OPENID_1" },
        content: "  hello mona  ",
        timestamp: "2026-12-04T03:00:00+08:00",
      },
    };
    ws.emitJson(msg1);
    ws.emitJson(msg1);
    await Bun.sleep(20);

    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 2,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-2",
        author: { user_openid: "USER_OPENID_1" },
        content: "second message",
        timestamp: "2026-12-04T03:00:05+08:00",
      },
    });
    await Bun.sleep(20);

    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 3,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-reset",
        author: { user_openid: "USER_OPENID_1" },
        content: "/new",
        timestamp: "2026-12-04T03:00:10+08:00",
      },
    });
    await Bun.sleep(20);

    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 4,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-3",
        author: { user_openid: "USER_OPENID_1" },
        content: "fresh start",
        timestamp: "2026-12-04T03:00:15+08:00",
      },
    });
    await Bun.sleep(20);

    expect(llmRequestBodies.length).toBe(3);

    const turn1Input = llmRequestBodies[0]!.input;
    const turn2Input = llmRequestBodies[1]!.input;
    const turn3Input = llmRequestBodies[2]!.input;

    expect(turn1Input.length).toBe(1);
    expect(turn2Input.length).toBe(3);
    expect(JSON.stringify(turn2Input.slice(0, 1))).toBe(JSON.stringify(turn1Input));
    expect(turn2Input[1]).toEqual({
      id: "msg_out_1",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "reply-1" }],
    });

    expect(turn3Input.length).toBe(1);
    const turn3Content = (turn3Input[0] as { content: Array<{ type: string; text: string }> }).content;
    expect(turn3Content[0]).toEqual({ type: "input_text", text: "fresh start" });
    expect(turn3Content[1]?.text).toContain("Current time:");

    for (const reply of qqReplies) {
      expect(reply.msg_type).toBe(2);
      expect(reply.content).toBeUndefined();
      expect(reply.msg_seq).toBe(1);
    }

    expect(qqReplies.map((r) => r.markdown.content)).toEqual([
      "reply-1",
      "reply-2",
      expect.stringContaining("上下文已重置"),
      "reply-3",
    ]);

    gateway.stop();
  });

  test("handles /model listing, switching mid-session from DeepSeek to Google Gemini, and unknown model", async () => {
    const qqReplies: string[] = [];
    const hitUrls: string[] = [];
    let geminiContents: unknown[] | undefined;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      }
      if (url.endsWith("/gateway")) {
        return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      }
      if (url.endsWith("/responses")) {
        hitUrls.push(url);
        return new Response(
          JSON.stringify({
            id: "resp_ds_1",
            status: "completed",
            output: [
              {
                id: "rs_ds",
                type: "reasoning",
                content: [{ type: "reasoning_text", text: "ds secret thought" }],
              },
              {
                id: "msg_ds_1",
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "来自 DeepSeek 的回复" }],
              },
            ],
          }),
        );
      }
      if (url.includes(":generateContent")) {
        hitUrls.push(url);
        const body = JSON.parse(String(init?.body)) as { contents: unknown[] };
        geminiContents = body.contents;
        return new Response(
          JSON.stringify({
            responseId: "gem_1",
            candidates: [
              {
                finishReason: "STOP",
                content: {
                  role: "model",
                  parts: [{ text: "来自 Gemini 的接力回复" }],
                },
              },
            ],
          }),
        );
      }
      if (url.includes("/v2/users/USER_MODEL/messages")) {
        const body = JSON.parse(String(init?.body)) as { markdown: { content: string } };
        qqReplies.push(body.markdown.content);
        return new Response(JSON.stringify({ id: `qq-m-${qqReplies.length}`, timestamp: "1" }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const sockets: MockWebSocket[] = [];
    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    const apiClient = new QQApiClient({ tokenManager, fetchFn });
    const models = makeTestRegistry(fetchFn);
    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const sessionStore = new SessionStore({ monaHome: await makeTempHome() });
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

    registerC2CChatHandler({
      gateway,
      apiClient,
      models,
      deepseek,
      sessionStore,
      logger: silentLogger,
    });
    await gateway.start();

    const ws = sockets[0]!;
    ws.emitJson({ op: OpCode.HELLO, d: { heartbeat_interval: 60_000 } });
    await Bun.sleep(10);

    // 1) Turn 1 on default deepseek-flash
    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 1,
      t: "C2C_MESSAGE_CREATE",
      d: { id: "m1", author: { user_openid: "USER_MODEL" }, content: "第一句", timestamp: "1" },
    });
    await Bun.sleep(20);

    // 2) /model lists available models with current marker
    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 2,
      t: "C2C_MESSAGE_CREATE",
      d: { id: "m2", author: { user_openid: "USER_MODEL" }, content: "/model", timestamp: "2" },
    });
    await Bun.sleep(20);

    // 3) /model unknown -> error reply
    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 3,
      t: "C2C_MESSAGE_CREATE",
      d: { id: "m3", author: { user_openid: "USER_MODEL" }, content: "/model nope", timestamp: "3" },
    });
    await Bun.sleep(20);

    // 4) /model gemini-flash -> switches active model
    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 4,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "m4",
        author: { user_openid: "USER_MODEL" },
        content: "/model gemini-flash",
        timestamp: "4",
      },
    });
    await Bun.sleep(20);

    // 5) Turn 2 continues the same session seamlessly on Google Gemini!
    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 5,
      t: "C2C_MESSAGE_CREATE",
      d: { id: "m5", author: { user_openid: "USER_MODEL" }, content: "继续聊", timestamp: "5" },
    });
    await Bun.sleep(20);

    expect(hitUrls).toEqual([
      "https://api.deepseek.com/responses",
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
    ]);
    expect(qqReplies[0]).toBe("来自 DeepSeek 的回复");
    expect(qqReplies[1]).toContain("当前模型：`deepseek-flash`");
    expect(qqReplies[1]).toContain("`gemini-flash`");
    expect(qqReplies[2]).toContain("未找到模型：`nope`");
    expect(qqReplies[3]).toContain("已切换模型为 `gemini-flash`");
    expect(qqReplies[4]).toBe("来自 Gemini 的接力回复");
    expect(await sessionStore.getActiveModel("c2c:USER_MODEL")).toBe("gemini-flash");

    // DeepSeek reasoning was stripped cleanly when replaying to Gemini, while assistant text was preserved
    expect(geminiContents).toHaveLength(3);
    expect((geminiContents![1] as { role: string; parts: unknown[] })).toEqual({
      role: "model",
      parts: [{ text: "来自 DeepSeek 的回复" }],
    });

    gateway.stop();
  });

  test("does not persist failed turn when model request fails", async () => {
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
    const models = makeTestRegistry(fetchFn);
    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const sessionStore = new SessionStore({ monaHome: await makeTempHome() });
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

    registerC2CChatHandler({
      gateway,
      apiClient,
      models,
      deepseek,
      sessionStore,
      logger: silentLogger,
    });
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

    await Bun.sleep(20);

    expect(sentBodies.length).toBe(1);
    expect(
      (sentBodies[0] as { msg_type: number; markdown: { content: string } }).msg_type,
    ).toBe(2);
    expect(
      (sentBodies[0] as { msg_type: number; markdown: { content: string } }).markdown.content,
    ).toContain("请稍后再试");

    const sessionId = await sessionStore.getOrCreateActiveSession("c2c:USER_OPENID_2");
    expect(await sessionStore.loadStoredMessages(sessionId)).toEqual([]);

    gateway.stop();
  });

  test("handles speak tool call end-to-end with incrementing msg_seq and skips redundant empty text", async () => {
    const uploadedFiles: unknown[] = [];
    const sentMessages: Array<{
      msg_type: number;
      msg_id?: string;
      msg_seq: number;
      media?: { file_info: string };
      markdown?: { content: string };
    }> = [];
    let llmRound = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      }
      if (url.endsWith("/gateway")) {
        return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      }
      if (url.endsWith("/v1/tools/tts")) {
        return new Response(new Uint8Array(24_000 * 2));
      }
      if (url.includes("/v2/users/USER_VOICE/files")) {
        uploadedFiles.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({ file_uuid: "uuid-1", file_info: "file-info-silk-1", ttl: 3600 }),
        );
      }
      if (url.includes("/v2/users/USER_VOICE/messages")) {
        sentMessages.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({ id: `qq-msg-${sentMessages.length}`, timestamp: "2026-12-04T05:00:00Z" }),
        );
      }
      if (url.endsWith("/responses")) {
        llmRound += 1;
        if (llmRound === 1) {
          return new Response(
            JSON.stringify({
              id: "resp_voice_1",
              status: "completed",
              output: [
                {
                  type: "function_call",
                  call_id: "call_speak_1",
                  name: "speak",
                  arguments: JSON.stringify({ text: "早安呀" }),
                },
              ],
            }),
          );
        }
        return new Response(
          JSON.stringify({
            id: "resp_voice_2",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "" }],
              },
            ],
          }),
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const sockets: MockWebSocket[] = [];
    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    const apiClient = new QQApiClient({ tokenManager, fetchFn });
    const models = makeTestRegistry(fetchFn);
    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const sessionStore = new SessionStore({ monaHome: await makeTempHome() });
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

    registerC2CChatHandler({
      gateway,
      apiClient,
      models,
      deepseek,
      sessionStore,
      logger: silentLogger,
    });
    await gateway.start();

    const ws = sockets[0]!;
    ws.emitJson({ op: OpCode.HELLO, d: { heartbeat_interval: 60_000 } });
    await Bun.sleep(10);

    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 1,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-voice-1",
        author: { user_openid: "USER_VOICE" },
        content: "用语音跟我说早安",
        timestamp: "2026-12-04T05:00:00+08:00",
      },
    });

    await Bun.sleep(50);

    expect(uploadedFiles.length).toBe(1);
    const upload = uploadedFiles[0] as {
      file_type: number;
      file_name: string;
      srv_send_msg: boolean;
      file_data: string;
    };
    expect(upload.file_type).toBe(3);
    expect(upload.file_name).toBe("voice.silk");
    expect(upload.srv_send_msg).toBe(false);
    expect(Buffer.from(upload.file_data, "base64").toString("ascii")).toContain("#!SILK_V3");

    expect(sentMessages.length).toBe(1);
    expect(sentMessages[0]).toEqual({
      msg_type: 7,
      media: { file_info: "file-info-silk-1" },
      msg_id: "msg-voice-1",
      msg_seq: 1,
    });

    gateway.stop();
  });

  test("sends interim tool-round text immediately and buffers beyond QQ 5-reply cap", async () => {
    const sentMessages: Array<{
      msg_type: number;
      msg_id?: string;
      msg_seq: number;
      markdown?: { content: string };
    }> = [];
    let llmRound = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      }
      if (url.endsWith("/gateway")) {
        return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      }
      if (url.includes("/v2/users/USER_MULTI/messages")) {
        sentMessages.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({ id: `qq-multi-${sentMessages.length}`, timestamp: "2026-12-04T06:50:00Z" }),
        );
      }
      if (url.endsWith("/responses")) {
        llmRound += 1;
        if (llmRound <= 5) {
          return new Response(
            JSON.stringify({
              id: `resp_m_${llmRound}`,
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: `step-${llmRound}` }],
                },
                {
                  type: "function_call",
                  call_id: `call_m_${llmRound}`,
                  name: "write",
                  arguments: JSON.stringify({ path: `f${llmRound}.txt`, content: "ok" }),
                },
              ],
            }),
          );
        }
        return new Response(
          JSON.stringify({
            id: "resp_m_6",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "step-6-final" }],
              },
            ],
          }),
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const sockets: MockWebSocket[] = [];
    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    const apiClient = new QQApiClient({ tokenManager, fetchFn });
    const models = makeTestRegistry(fetchFn);
    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const sessionStore = new SessionStore({ monaHome: await makeTempHome() });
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

    registerC2CChatHandler({
      gateway,
      apiClient,
      models,
      deepseek,
      sessionStore,
      logger: silentLogger,
    });
    await gateway.start();

    const ws = sockets[0]!;
    ws.emitJson({ op: OpCode.HELLO, d: { heartbeat_interval: 60_000 } });
    await Bun.sleep(10);

    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 1,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-multi-1",
        author: { user_openid: "USER_MULTI" },
        content: "do 6 steps",
        timestamp: "2026-12-04T06:50:00+08:00",
      },
    });

    await Bun.sleep(60);

    expect(sentMessages.length).toBe(5);
    expect(sentMessages.map((m) => m.msg_seq)).toEqual([1, 2, 3, 4, 5]);
    expect(sentMessages.map((m) => m.markdown?.content)).toEqual([
      "step-1",
      "step-2",
      "step-3",
      "step-4",
      "step-5\n\nstep-6-final",
    ]);

    gateway.stop();
  });

  test("downloads QQ image attachment to local media store and replays across turns via data URL", async () => {
    const downloadedUrls: string[] = [];
    const llmInputs: unknown[][] = [];
    const qqReplies: string[] = [];
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    let turn = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      }
      if (url.endsWith("/gateway")) {
        return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      }
      if (url === "https://multimedia.nt.qq.com.cn/shot.png") {
        downloadedUrls.push(url);
        return new Response(pngBytes, { status: 200 });
      }
      if (url.endsWith("/responses")) {
        turn += 1;
        const body = JSON.parse(String(init?.body)) as { input: unknown[] };
        llmInputs.push(body.input);
        return new Response(
          JSON.stringify({
            id: `resp_img_${turn}`,
            status: "completed",
            output: [
              {
                id: `msg_img_${turn}`,
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: turn === 1 ? "这是一张截图。" : "是的，就是刚才那张图。",
                  },
                ],
              },
            ],
          }),
        );
      }
      if (url.includes("/v2/users/USER_IMG/messages")) {
        const body = JSON.parse(String(init?.body)) as { markdown: { content: string } };
        qqReplies.push(body.markdown.content);
        return new Response(
          JSON.stringify({ id: `qq-img-${qqReplies.length}`, timestamp: "2026-12-04T07:20:00Z" }),
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const sockets: MockWebSocket[] = [];
    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    const apiClient = new QQApiClient({ tokenManager, fetchFn });
    const models = makeTestRegistry(fetchFn);
    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const sessionStore = new SessionStore({ monaHome: await makeTempHome() });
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

    registerC2CChatHandler({
      gateway,
      apiClient,
      models,
      deepseek,
      sessionStore,
      logger: silentLogger,
      fetchFn,
    });
    await gateway.start();

    const ws = sockets[0]!;
    ws.emitJson({ op: OpCode.HELLO, d: { heartbeat_interval: 60_000 } });
    await Bun.sleep(10);

    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 1,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-img-1",
        author: { user_openid: "USER_IMG" },
        content: "",
        timestamp: "2026-12-04T07:20:00+08:00",
        attachments: [
          {
            content_type: "image/png",
            filename: "shot.png",
            url: "//multimedia.nt.qq.com.cn/shot.png",
          },
        ],
      },
    });
    await Bun.sleep(30);

    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 2,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-img-2",
        author: { user_openid: "USER_IMG" },
        content: "能看清细节吗",
        timestamp: "2026-12-04T07:20:05+08:00",
      },
    });
    await Bun.sleep(30);

    const expectedDataUrl = `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`;
    expect(downloadedUrls).toEqual(["https://multimedia.nt.qq.com.cn/shot.png"]);
    expect(llmInputs.length).toBe(2);
    expect(llmInputs[0]!.length).toBe(1);
    const turn1ImgParts = (llmInputs[0]![0] as { content: unknown[] }).content;
    expect(turn1ImgParts[0]).toEqual({ type: "input_image", image_url: expectedDataUrl });
    expect((turn1ImgParts[1] as { text?: string }).text).toContain("Current time:");
    expect(JSON.stringify(llmInputs[1]!.slice(0, 1))).toBe(JSON.stringify(llmInputs[0]!));
    expect(qqReplies).toEqual(["这是一张截图。", "是的，就是刚才那张图。"]);

    gateway.stop();
  });

  test("scheduled job runs in user's active session and sends active C2C message without msg_id", async () => {
    const monaHome = await makeTempHome();
    const sentPayloads: Array<Record<string, unknown>> = [];
    const llmInputs: unknown[][] = [];
    let turn = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      }
      if (url.endsWith("/gateway")) {
        return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      }
      if (url.endsWith("/responses")) {
        turn += 1;
        const body = JSON.parse(String(init?.body)) as { input: unknown[] };
        llmInputs.push(body.input);
        return new Response(
          JSON.stringify({
            id: `resp_sch_${turn}`,
            status: "completed",
            output: [
              {
                id: `msg_sch_${turn}`,
                type: "message",
                role: "assistant",
                status: "completed",
                content: [
                  {
                    type: "output_text",
                    text: turn === 1 ? "早安！今天天气不错。" : "记得带件外套哦。",
                  },
                ],
              },
            ],
          }),
        );
      }
      if (url.includes("/v2/users/USER_SCH/messages")) {
        sentPayloads.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({ id: `qq-sch-${sentPayloads.length}`, timestamp: "2026-12-04T07:00:00Z" }),
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const sockets: MockWebSocket[] = [];
    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    const apiClient = new QQApiClient({ tokenManager, fetchFn });
    const models = makeTestRegistry(fetchFn);
    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const sessionStore = new SessionStore({ monaHome });
    const scheduleStore = new ScheduleStore({ monaHome });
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

    const executorOptions = {
      apiClient,
      models,
      deepseek,
      sessionStore,
      scheduleStore,
      workspace: monaHome,
      logger: silentLogger,
    };

    registerC2CChatHandler({ ...executorOptions, gateway });
    await gateway.start();

    const ws = sockets[0]!;
    ws.emitJson({ op: OpCode.HELLO, d: { heartbeat_interval: 60_000 } });
    await Bun.sleep(10);

    const { job } = await scheduleStore.create({
      openid: "USER_SCH",
      cron: "0 7 * * *",
      prompt: "跟用户道早安",
    });

    await runScheduledJob(executorOptions, job, new Date(2026, 11, 4, 7, 0));

    expect(sentPayloads.length).toBe(1);
    expect(sentPayloads[0]).toEqual({
      msg_type: 2,
      markdown: { content: "早安！今天天气不错。" },
    });
    expect(sentPayloads[0]!.msg_id).toBeUndefined();
    expect(sentPayloads[0]!.msg_seq).toBeUndefined();

    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 1,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-followup-1",
        author: { user_openid: "USER_SCH" },
        content: "冷吗？",
        timestamp: "2026-12-04T07:05:00+08:00",
      },
    });
    await Bun.sleep(30);

    expect(llmInputs.length).toBe(2);
    expect(llmInputs[1]!.length).toBe(3);
    expect(JSON.stringify(llmInputs[1]!.slice(0, 1))).toBe(JSON.stringify(llmInputs[0]!));
    expect(sentPayloads[1]).toEqual({
      msg_type: 2,
      markdown: { content: "记得带件外套哦。" },
      msg_id: "msg-followup-1",
      msg_seq: 1,
    });

    gateway.stop();
  });

  test("handles send_image tool call for local file and URL end-to-end", async () => {
    const monaHome = await makeTempHome();
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42]);
    await writeFile(join(monaHome, "chart.png"), pngBytes);

    const uploadedFiles: Array<Record<string, unknown>> = [];
    const sentMessages: Array<Record<string, unknown>> = [];
    let llmRound = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      }
      if (url.endsWith("/gateway")) {
        return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      }
      if (url.includes("/v2/users/USER_SEND_IMG/files")) {
        uploadedFiles.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            file_uuid: `uuid-${uploadedFiles.length}`,
            file_info: `file-info-img-${uploadedFiles.length}`,
            ttl: 3600,
          }),
        );
      }
      if (url.includes("/v2/users/USER_SEND_IMG/messages")) {
        sentMessages.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({ id: `qq-img-out-${sentMessages.length}`, timestamp: "2026-12-06T00:00:00Z" }),
        );
      }
      if (url.endsWith("/responses")) {
        llmRound += 1;
        if (llmRound === 1) {
          return new Response(
            JSON.stringify({
              id: "resp_send_img_1",
              status: "completed",
              output: [
                {
                  type: "function_call",
                  call_id: "call_img_local",
                  name: "send_image",
                  arguments: JSON.stringify({ path: "chart.png" }),
                },
                {
                  type: "function_call",
                  call_id: "call_img_url",
                  name: "send_image",
                  arguments: JSON.stringify({ url: "https://example.com/photo.jpg" }),
                },
              ],
            }),
          );
        }
        return new Response(
          JSON.stringify({
            id: "resp_send_img_2",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "" }],
              },
            ],
          }),
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const sockets: MockWebSocket[] = [];
    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    const apiClient = new QQApiClient({ tokenManager, fetchFn });
    const models = makeTestRegistry(fetchFn);
    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const sessionStore = new SessionStore({ monaHome });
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

    registerC2CChatHandler({
      gateway,
      apiClient,
      models,
      deepseek,
      sessionStore,
      logger: silentLogger,
    });
    await gateway.start();

    const ws = sockets[0]!;
    ws.emitJson({ op: OpCode.HELLO, d: { heartbeat_interval: 60_000 } });
    await Bun.sleep(10);

    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 1,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-send-img-1",
        author: { user_openid: "USER_SEND_IMG" },
        content: "把图发给我",
        timestamp: "2026-12-06T00:00:00+08:00",
      },
    });

    await Bun.sleep(50);

    expect(uploadedFiles.length).toBe(2);
    expect(uploadedFiles).toContainEqual({
      file_type: 1,
      file_name: "chart.png",
      file_data: Buffer.from(pngBytes).toString("base64"),
      srv_send_msg: false,
    });
    expect(uploadedFiles).toContainEqual({
      file_type: 1,
      url: "https://example.com/photo.jpg",
      srv_send_msg: false,
    });

    expect(sentMessages.length).toBe(2);
    expect(sentMessages.map((m) => m.msg_type)).toEqual([7, 7]);
    expect(sentMessages.map((m) => m.msg_seq)).toEqual([1, 2]);
    expect(sentMessages.map((m) => m.msg_id)).toEqual(["msg-send-img-1", "msg-send-img-1"]);

    gateway.stop();
  });

  test("splitReplyBubbles splits two-part replies on blank or single newline while preserving code fences, lists, and long replies", () => {
    expect(splitReplyBubbles("先睡吧\n\n明早我叫你")).toEqual(["先睡吧", "明早我叫你"]);
    expect(splitReplyBubbles("先睡吧\r\n\r\n\r\n明早我叫你")).toEqual(["先睡吧", "明早我叫你"]);
    expect(splitReplyBubbles("早安呀\n今天降温了记得多穿点")).toEqual([
      "早安呀",
      "今天降温了记得多穿点",
    ]);

    expect(splitReplyBubbles("第一段\n\n第二段\n\n第三段")).toEqual([
      "第一段\n\n第二段\n\n第三段",
    ]);
    expect(splitReplyBubbles("第一行\n第二行\n第三行")).toEqual(["第一行\n第二行\n第三行"]);

    const withCode = "代码在这：\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```";
    expect(splitReplyBubbles(withCode)).toEqual([
      "代码在这：",
      "```ts\nconst a = 1;\n\nconst b = 2;\n```",
    ]);
    expect(splitReplyBubbles("代码在这：\n```ts\nconst a = 1;\nconst b = 2;\n```")).toEqual([
      "代码在这：",
      "```ts\nconst a = 1;\nconst b = 2;\n```",
    ]);

    const onlyCodeWithBlanks = "~~~sh\necho 1\n\necho 2\n\necho 3\n~~~";
    expect(splitReplyBubbles(onlyCodeWithBlanks)).toEqual([onlyCodeWithBlanks]);

    expect(splitReplyBubbles("用 ```foo``` 就行\n顺便测一下")).toEqual([
      "用 ```foo``` 就行",
      "顺便测一下",
    ]);

    // Structured Markdown blocks joined by a single newline stay intact
    expect(splitReplyBubbles("- 苹果\n- 香蕉")).toEqual(["- 苹果\n- 香蕉"]);
    expect(splitReplyBubbles("1. 先改配置\n2. 再重启")).toEqual(["1. 先改配置\n2. 再重启"]);
    expect(splitReplyBubbles("## 结论\n可以这样做")).toEqual(["## 结论\n可以这样做"]);
    expect(splitReplyBubbles("> 第一句\n> 第二句")).toEqual(["> 第一句\n> 第二句"]);

    expect(splitReplyBubbles("第一句\n\n第二句", 1)).toEqual(["第一句\n\n第二句"]);
  });

  test("splits final C2C reply into 2 bubbles when passive slots allow and keeps single bubble when only 1 slot left", async () => {
    const monaHome = await makeTempHome();
    const sentMessages: Array<{ content?: string; msg_id?: string; msg_seq?: number }> = [];
    let scenario: "two-bubbles" | "three-paragraphs" | "one-slot-left" = "two-bubbles";
    let roundInSlotScenario = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
      }
      if (url.includes("/v2/users/") && url.endsWith("/messages")) {
        const body = JSON.parse(String(init?.body)) as {
          markdown?: { content?: string };
          msg_id?: string;
          msg_seq?: number;
        };
        sentMessages.push({
          content: body.markdown?.content,
          msg_id: body.msg_id,
          msg_seq: body.msg_seq,
        });
        return new Response(JSON.stringify({ id: `r-${sentMessages.length}`, timestamp: "1" }));
      }
      if (url === "https://api.deepseek.com/responses") {
        if (scenario === "two-bubbles") {
          return new Response(
            JSON.stringify({
              id: "resp_b1",
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "好的，知道了\n\n对了你记得早点睡" }],
                },
              ],
            }),
          );
        }
        if (scenario === "three-paragraphs") {
          return new Response(
            JSON.stringify({
              id: "resp_b2",
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: "第一段\n\n第二段\n\n第三段" }],
                },
              ],
            }),
          );
        }
        roundInSlotScenario += 1;
        if (roundInSlotScenario <= 4) {
          return new Response(
            JSON.stringify({
              id: `resp_slot_${roundInSlotScenario}`,
              status: "completed",
              output: [
                {
                  type: "message",
                  role: "assistant",
                  content: [{ type: "output_text", text: `进度 ${roundInSlotScenario}` }],
                },
                {
                  type: "function_call",
                  call_id: `c_slot_${roundInSlotScenario}`,
                  name: "noop",
                  arguments: "{}",
                },
              ],
            }),
          );
        }
        return new Response(
          JSON.stringify({
            id: "resp_slot_final",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "搞定了\n\n还剩最后一个槽位不能拆" }],
              },
            ],
          }),
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    const apiClient = new QQApiClient({ tokenManager, fetchFn });
    const models = makeTestRegistry(fetchFn);
    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const sessionStore = new SessionStore({ monaHome });

    scenario = "two-bubbles";
    await runC2CAgentTurn({
      apiClient,
      models,
      deepseek,
      sessionStore,
      openid: "USER_SPLIT",
      userContent: [{ type: "text", text: "晚安" }],
      msgId: "msg-split-1",
      logger: silentLogger,
    });
    expect(sentMessages).toEqual([
      { content: "好的，知道了", msg_id: "msg-split-1", msg_seq: 1 },
      { content: "对了你记得早点睡", msg_id: "msg-split-1", msg_seq: 2 },
    ]);

    sentMessages.length = 0;
    scenario = "three-paragraphs";
    await runC2CAgentTurn({
      apiClient,
      models,
      deepseek,
      sessionStore,
      openid: "USER_SPLIT",
      userContent: [{ type: "text", text: "写长一点" }],
      msgId: "msg-split-2",
      logger: silentLogger,
    });
    expect(sentMessages).toEqual([
      { content: "第一段\n\n第二段\n\n第三段", msg_id: "msg-split-2", msg_seq: 1 },
    ]);

    sentMessages.length = 0;
    scenario = "one-slot-left";
    await runC2CAgentTurn({
      apiClient,
      models,
      deepseek,
      sessionStore,
      openid: "USER_SPLIT",
      userContent: [{ type: "text", text: "跑四步" }],
      msgId: "msg-split-3",
      executeTool: async () => "ok",
      logger: silentLogger,
    });
    expect(sentMessages.map((m) => m.msg_seq)).toEqual([1, 2, 3, 4, 5]);
    expect(sentMessages[4]?.content).toBe("搞定了\n\n还剩最后一个槽位不能拆");
  });
});
