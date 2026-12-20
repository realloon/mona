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
import type { Logger } from "../src/logger.ts";
import { ModelRegistry } from "../src/models.ts";
import { QQTokenManager } from "../src/qq/auth.ts";
import { QQApiClient } from "../src/qq/client.ts";
import { QQGateway, type WebSocketLike } from "../src/qq/gateway.ts";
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
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  emitJson(payload: unknown): void {
    this.emit("message", { data: JSON.stringify(payload) });
  }
}

const silentLogger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const tempDirs: string[] = [];
const activeGateways: QQGateway[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mona-bot-test-"));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await Bun.sleep(2);
  }
}

function makeTestRegistry(fetchFn: typeof fetch): ModelRegistry {
  const config: AppConfig = {
    logLevel: "info",
    qq: { appId: "app-1", appSecret: "secret-1" },
    deepseek: { apiKey: "sk-test" },
    providers: {
      deepseek: { protocol: "responses", baseURL: "https://api.deepseek.com", apiKey: "sk-test" },
      google: { protocol: "gemini", apiKey: "goog-test" },
    },
    models: {
      "deepseek-flash": { provider: "deepseek", model: "deepseek-flash" },
      "gemini-flash": { provider: "google", model: "gemini-2.5-flash" },
    },
    defaultModel: "deepseek-flash",
  };
  return new ModelRegistry(config, { fetchFn });
}

async function setupBot(fetchFn: typeof fetch, opts: { monaHome?: string; withSchedule?: boolean } = {}) {
  const monaHome = opts.monaHome ?? (await makeTempHome());
  const sockets: MockWebSocket[] = [];
  const tokenManager = new QQTokenManager({ appId: "app-1", appSecret: "secret-1", fetchFn });
  const apiClient = new QQApiClient({ tokenManager, fetchFn });
  const models = makeTestRegistry(fetchFn);
  const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
  const sessionStore = new SessionStore({ monaHome });
  const scheduleStore = opts.withSchedule ? new ScheduleStore({ monaHome }) : undefined;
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
  activeGateways.push(gateway);

  const executorOptions = {
    apiClient,
    models,
    deepseek,
    sessionStore,
    scheduleStore,
    workspace: monaHome,
    logger: silentLogger,
  };
  registerC2CChatHandler({ ...executorOptions, gateway, fetchFn });
  await gateway.start();

  const ws = sockets[0]!;
  ws.emitJson({ op: OpCode.HELLO, d: { heartbeat_interval: 60_000 } });
  await waitFor(() => ws.sent.length >= 1);

  return { ws, monaHome, apiClient, models, deepseek, sessionStore, scheduleStore, gateway, executorOptions };
}

afterEach(async () => {
  while (activeGateways.length > 0) activeGateways.pop()!.stop();
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("QQGateway + C2C multi-model chat handler", () => {
  test("preserves byte-identical multi-turn prefix and resets context on /new", async () => {
    const llmRequestBodies: Array<{ model: string; input: unknown[] }> = [];
    const qqReplies: Array<{ msg_type: number; markdown: { content: string }; msg_id: string; msg_seq: number; content?: unknown }> = [];
    let turn = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      if (url.endsWith("/responses")) {
        turn += 1;
        llmRequestBodies.push(JSON.parse(String(init?.body)) as { model: string; input: unknown[] });
        return new Response(JSON.stringify({
          id: `resp_${turn}`,
          status: "completed",
          model: "deepseek-flash",
          output: [{ id: `msg_out_${turn}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: `reply-${turn}` }] }],
          usage: { input_tokens: 10 * turn, output_tokens: 5, input_tokens_details: { cached_tokens: turn > 1 ? 10 : 0 } },
        }));
      }
      if (url.includes("/v2/users/USER_OPENID_1/messages")) {
        qqReplies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: `qq-reply-${qqReplies.length}`, timestamp: "2026-12-04T03:00:00Z" }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { ws } = await setupBot(fetchFn);
    expect(JSON.parse(ws.sent[0]!).op).toBe(OpCode.IDENTIFY);

    const msg1 = { op: OpCode.DISPATCH, s: 1, t: "C2C_MESSAGE_CREATE", d: { id: "msg-1", author: { user_openid: "USER_OPENID_1" }, content: "  hello mona  ", timestamp: "1" } };
    ws.emitJson(msg1);
    ws.emitJson(msg1);
    await waitFor(() => qqReplies.length === 1);

    ws.emitJson({ op: OpCode.DISPATCH, s: 2, t: "C2C_MESSAGE_CREATE", d: { id: "msg-2", author: { user_openid: "USER_OPENID_1" }, content: "second message", timestamp: "2" } });
    await waitFor(() => qqReplies.length === 2);

    ws.emitJson({ op: OpCode.DISPATCH, s: 3, t: "C2C_MESSAGE_CREATE", d: { id: "msg-reset", author: { user_openid: "USER_OPENID_1" }, content: "/new", timestamp: "3" } });
    await waitFor(() => qqReplies.length === 3);

    ws.emitJson({ op: OpCode.DISPATCH, s: 4, t: "C2C_MESSAGE_CREATE", d: { id: "msg-3", author: { user_openid: "USER_OPENID_1" }, content: "fresh start", timestamp: "4" } });
    await waitFor(() => qqReplies.length === 4);

    expect(llmRequestBodies).toHaveLength(3);
    const [t1, t2, t3] = llmRequestBodies.map((b) => b.input);
    expect(t1!).toHaveLength(1);
    expect(t2!).toHaveLength(3);
    expect(JSON.stringify(t2!.slice(0, 1))).toBe(JSON.stringify(t1));
    expect(t2![1]).toEqual({ id: "msg_out_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "reply-1" }] });
    expect(t3!).toHaveLength(1);
    const t3Content = (t3![0] as { content: Array<{ type: string; text: string }> }).content;
    expect(t3Content[0]).toEqual({ type: "input_text", text: "fresh start" });
    expect(t3Content[1]?.text).toContain("Current time:");

    for (const reply of qqReplies) {
      expect(reply.msg_type).toBe(2);
      expect(reply.content).toBeUndefined();
      expect(reply.msg_seq).toBe(1);
    }
    expect(qqReplies.map((r) => r.markdown.content)).toEqual(["reply-1", "reply-2", expect.stringContaining("上下文已重置"), "reply-3"]);
  });

  test("serializes concurrent messages for the same user so turns never interleave in session history", async () => {
    const llmInputs: unknown[][] = [];
    const qqReplies: string[] = [];
    let releaseFirstTurn!: () => void;
    let firstTurnStarted = false;
    let calls = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
      if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      if (url.endsWith("/responses")) {
        calls += 1;
        const myCall = calls;
        llmInputs.push((JSON.parse(String(init?.body)) as { input: unknown[] }).input);
        if (myCall === 1) {
          firstTurnStarted = true;
          await new Promise<void>((r) => { releaseFirstTurn = r; });
        }
        return new Response(JSON.stringify({
          id: `resp_conc_${myCall}`,
          status: "completed",
          output: [{ id: `msg_conc_${myCall}`, type: "message", role: "assistant", content: [{ type: "output_text", text: `ans-${myCall}` }] }],
        }));
      }
      if (url.includes("/v2/users/USER_CONC/messages")) {
        qqReplies.push((JSON.parse(String(init?.body)) as { markdown: { content: string } }).markdown.content);
        return new Response(JSON.stringify({ id: `r-${qqReplies.length}`, timestamp: "1" }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { ws } = await setupBot(fetchFn);

    // Send 2 messages back-to-back while turn 1 is blocked in-flight
    ws.emitJson({ op: OpCode.DISPATCH, s: 1, t: "C2C_MESSAGE_CREATE", d: { id: "c1", author: { user_openid: "USER_CONC" }, content: "第一条", timestamp: "1" } });
    await waitFor(() => firstTurnStarted);
    ws.emitJson({ op: OpCode.DISPATCH, s: 2, t: "C2C_MESSAGE_CREATE", d: { id: "c2", author: { user_openid: "USER_CONC" }, content: "第二条", timestamp: "2" } });

    // Turn 2 must NOT have called LLM yet
    await Bun.sleep(15);
    expect(calls).toBe(1);

    releaseFirstTurn();
    await waitFor(() => qqReplies.length === 2);

    // Turn 2 saw Turn 1's complete user + assistant prefix
    expect(llmInputs).toHaveLength(2);
    expect(llmInputs[0]!).toHaveLength(1);
    expect(llmInputs[1]!).toHaveLength(3);
    expect(JSON.stringify(llmInputs[1]!.slice(0, 1))).toBe(JSON.stringify(llmInputs[0]!));
    expect(qqReplies).toEqual(["ans-1", "ans-2"]);
  });

  test("handles /model listing, switching mid-session from DeepSeek to Google Gemini, and unknown model", async () => {
    const qqReplies: string[] = [];
    const hitUrls: string[] = [];
    let geminiContents: unknown[] | undefined;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      if (url.endsWith("/responses")) {
        hitUrls.push(url);
        return new Response(JSON.stringify({
          id: "resp_ds_1",
          status: "completed",
          output: [
            { id: "rs_ds", type: "reasoning", content: [{ type: "reasoning_text", text: "ds secret thought" }] },
            { id: "msg_ds_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "来自 DeepSeek 的回复" }] },
          ],
        }));
      }
      if (url.includes(":generateContent")) {
        hitUrls.push(url);
        geminiContents = (JSON.parse(String(init?.body)) as { contents: unknown[] }).contents;
        return new Response(JSON.stringify({
          responseId: "gem_1",
          candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "来自 Gemini 的接力回复" }] } }],
        }));
      }
      if (url.includes("/v2/users/USER_MODEL/messages")) {
        qqReplies.push((JSON.parse(String(init?.body)) as { markdown: { content: string } }).markdown.content);
        return new Response(JSON.stringify({ id: `qq-m-${qqReplies.length}`, timestamp: "1" }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { ws, sessionStore } = await setupBot(fetchFn);

    const send = (s: number, id: string, content: string) =>
      ws.emitJson({ op: OpCode.DISPATCH, s, t: "C2C_MESSAGE_CREATE", d: { id, author: { user_openid: "USER_MODEL" }, content, timestamp: String(s) } });

    send(1, "m1", "第一句");
    await waitFor(() => qqReplies.length === 1);
    send(2, "m2", "/model");
    await waitFor(() => qqReplies.length === 2);
    send(3, "m3", "/model nope");
    await waitFor(() => qqReplies.length === 3);
    send(4, "m4", "/model gemini-flash");
    await waitFor(() => qqReplies.length === 4);
    send(5, "m5", "继续聊");
    await waitFor(() => qqReplies.length === 5);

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
    expect(geminiContents).toHaveLength(3);
    expect(geminiContents![1]).toEqual({ role: "model", parts: [{ text: "来自 DeepSeek 的回复" }] });
  });

  test("does not persist failed turn when model request fails", async () => {
    const sentBodies: unknown[] = [];
    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      if (url.endsWith("/responses")) return new Response(JSON.stringify({ error: { message: "rate limit" } }), { status: 429 });
      if (url.includes("/v2/users/USER_OPENID_2/messages")) {
        sentBodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: "reply-err", timestamp: "1" }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { ws, sessionStore } = await setupBot(fetchFn);
    ws.emitJson({ op: OpCode.DISPATCH, s: 1, t: "C2C_MESSAGE_CREATE", d: { id: "msg-err", author: { user_openid: "USER_OPENID_2" }, content: "ping", timestamp: "1" } });
    await waitFor(() => sentBodies.length === 1);

    const body = sentBodies[0] as { msg_type: number; markdown: { content: string } };
    expect(body.msg_type).toBe(2);
    expect(body.markdown.content).toContain("请稍后再试");
    const sessionId = await sessionStore.getOrCreateActiveSession("c2c:USER_OPENID_2");
    expect(await sessionStore.loadStoredMessages(sessionId)).toEqual([]);
  });

  test("handles speak tool call end-to-end and skips redundant empty text", async () => {
    const uploadedFiles: unknown[] = [];
    const sentMessages: Array<{ msg_type: number; msg_id?: string; msg_seq: number; media?: { file_info: string } }> = [];
    let llmRound = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      if (url.endsWith("/v1/tools/tts")) return new Response(new Uint8Array(24_000 * 2));
      if (url.includes("/v2/users/USER_VOICE/files")) {
        uploadedFiles.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ file_uuid: "uuid-1", file_info: "file-info-silk-1", ttl: 3600 }));
      }
      if (url.includes("/v2/users/USER_VOICE/messages")) {
        sentMessages.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: `qq-msg-${sentMessages.length}`, timestamp: "1" }));
      }
      if (url.endsWith("/responses")) {
        llmRound += 1;
        if (llmRound === 1) {
          return new Response(JSON.stringify({
            id: "resp_voice_1",
            status: "completed",
            output: [{ type: "function_call", call_id: "call_speak_1", name: "speak", arguments: JSON.stringify({ text: "早安呀" }) }],
          }));
        }
        return new Response(JSON.stringify({
          id: "resp_voice_2",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "" }] }],
        }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { ws } = await setupBot(fetchFn);
    ws.emitJson({ op: OpCode.DISPATCH, s: 1, t: "C2C_MESSAGE_CREATE", d: { id: "msg-voice-1", author: { user_openid: "USER_VOICE" }, content: "用语音跟我说早安", timestamp: "1" } });
    await waitFor(() => llmRound === 2 && sentMessages.length === 1);

    const upload = uploadedFiles[0] as { file_type: number; file_name: string; srv_send_msg: boolean; file_data: string };
    expect(upload.file_type).toBe(3);
    expect(upload.file_name).toBe("voice.silk");
    expect(upload.srv_send_msg).toBe(false);
    expect(Buffer.from(upload.file_data, "base64").toString("ascii")).toContain("#!SILK_V3");
    expect(sentMessages).toEqual([{ msg_type: 7, media: { file_info: "file-info-silk-1" }, msg_id: "msg-voice-1", msg_seq: 1 }]);
  });

  test("sends interim tool-round text immediately and buffers beyond QQ 5-reply cap", async () => {
    const sentMessages: Array<{ msg_type: number; msg_id?: string; msg_seq: number; markdown?: { content: string } }> = [];
    let llmRound = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      if (url.includes("/v2/users/USER_MULTI/messages")) {
        sentMessages.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: `qq-multi-${sentMessages.length}`, timestamp: "1" }));
      }
      if (url.endsWith("/responses")) {
        llmRound += 1;
        if (llmRound <= 5) {
          return new Response(JSON.stringify({
            id: `resp_m_${llmRound}`,
            status: "completed",
            output: [
              { type: "message", role: "assistant", content: [{ type: "output_text", text: `step-${llmRound}` }] },
              { type: "function_call", call_id: `call_m_${llmRound}`, name: "write", arguments: JSON.stringify({ path: `f${llmRound}.txt`, content: "ok" }) },
            ],
          }));
        }
        return new Response(JSON.stringify({
          id: "resp_m_6",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "step-6-final" }] }],
        }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { ws } = await setupBot(fetchFn);
    ws.emitJson({ op: OpCode.DISPATCH, s: 1, t: "C2C_MESSAGE_CREATE", d: { id: "msg-multi-1", author: { user_openid: "USER_MULTI" }, content: "do 6 steps", timestamp: "1" } });
    await waitFor(() => sentMessages.length === 5);

    expect(sentMessages.map((m) => m.msg_seq)).toEqual([1, 2, 3, 4, 5]);
    expect(sentMessages.map((m) => m.markdown?.content)).toEqual(["step-1", "step-2", "step-3", "step-4", "step-5\n\nstep-6-final"]);
  });

  test("does not duplicate final-round text when hitting maxRounds and still delivers max-rounds notice", async () => {
    const monaHome = await makeTempHome();
    const sentMessages: Array<{ content?: string; msg_seq?: number }> = [];
    let round = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
      if (url.includes("/v2/users/USER_MAX/messages")) {
        const body = JSON.parse(String(init?.body)) as { markdown?: { content?: string }; msg_seq?: number };
        sentMessages.push({ content: body.markdown?.content, msg_seq: body.msg_seq });
        return new Response(JSON.stringify({ id: `r-${sentMessages.length}`, timestamp: "1" }));
      }
      if (url.endsWith("/responses")) {
        round += 1;
        return new Response(JSON.stringify({
          id: `resp_max_${round}`,
          status: "completed",
          output: [
            { type: "message", role: "assistant", content: [{ type: "output_text", text: `思考第 ${round} 轮` }] },
            { type: "function_call", call_id: `c_max_${round}`, name: "noop", arguments: "{}" },
          ],
        }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    await runC2CAgentTurn({
      apiClient: new QQApiClient({ tokenManager, fetchFn }),
      models: makeTestRegistry(fetchFn),
      deepseek: new DeepSeekClient({ apiKey: "sk-test", fetchFn }),
      sessionStore: new SessionStore({ monaHome }),
      openid: "USER_MAX",
      userContent: [{ type: "text", text: "一直跑" }],
      msgId: "msg-max-1",
      maxRounds: 2,
      executeTool: async () => "ok",
      logger: silentLogger,
    });

    expect(sentMessages).toEqual([
      { content: "思考第 1 轮", msg_seq: 1 },
      { content: "思考第 2 轮", msg_seq: 2 },
      { content: "已达到单轮工具调用上限，请继续告诉我下一步。", msg_seq: 3 },
    ]);
  });

  test("falls back to active message when media calls exhaust all 5 passive reply slots", async () => {
    const monaHome = await makeTempHome();
    const sentMessages: Array<{ msg_type: number; msg_id?: string; msg_seq?: number; markdown?: { content: string } }> = [];
    let round = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
      if (url.includes("/v2/users/USER_OVERFLOW/files")) {
        return new Response(JSON.stringify({ file_uuid: "u", file_info: "fi", ttl: 3600 }));
      }
      if (url.includes("/v2/users/USER_OVERFLOW/messages")) {
        sentMessages.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: `r-${sentMessages.length}`, timestamp: "1" }));
      }
      if (url.endsWith("/responses")) {
        round += 1;
        if (round === 1) {
          return new Response(JSON.stringify({
            id: "resp_ov_1",
            status: "completed",
            output: Array.from({ length: 5 }, (_, i) => ({
              type: "function_call",
              call_id: `call_img_${i + 1}`,
              name: "send_image",
              arguments: JSON.stringify({ url: `https://example.com/${i + 1}.png` }),
            })),
          }));
        }
        return new Response(JSON.stringify({
          id: "resp_ov_2",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "5 张图都发完啦！" }] }],
        }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    await runC2CAgentTurn({
      apiClient: new QQApiClient({ tokenManager, fetchFn }),
      models: makeTestRegistry(fetchFn),
      deepseek: new DeepSeekClient({ apiKey: "sk-test", fetchFn }),
      sessionStore: new SessionStore({ monaHome }),
      openid: "USER_OVERFLOW",
      userContent: [{ type: "text", text: "发 5 张图再告诉我" }],
      msgId: "msg-ov-1",
      logger: silentLogger,
    });

    expect(sentMessages).toHaveLength(6);
    expect(sentMessages.slice(0, 5).map((m) => m.msg_seq)).toEqual([1, 2, 3, 4, 5]);
    // 6th message falls back to active message (no msg_id / msg_seq >= 6)
    expect(sentMessages[5]).toEqual({ msg_type: 2, markdown: { content: "5 张图都发完啦！" } });
  });

  test("downloads QQ image attachment to local media store and replays across turns via data URL", async () => {
    const downloadedUrls: string[] = [];
    const llmInputs: unknown[][] = [];
    const qqReplies: string[] = [];
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    let turn = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      if (url === "https://multimedia.nt.qq.com.cn/shot.png") {
        downloadedUrls.push(url);
        return new Response(pngBytes, { status: 200 });
      }
      if (url.endsWith("/responses")) {
        turn += 1;
        llmInputs.push((JSON.parse(String(init?.body)) as { input: unknown[] }).input);
        return new Response(JSON.stringify({
          id: `resp_img_${turn}`,
          status: "completed",
          output: [{ id: `msg_img_${turn}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: turn === 1 ? "这是一张截图。" : "是的，就是刚才那张图。" }] }],
        }));
      }
      if (url.includes("/v2/users/USER_IMG/messages")) {
        qqReplies.push((JSON.parse(String(init?.body)) as { markdown: { content: string } }).markdown.content);
        return new Response(JSON.stringify({ id: `qq-img-${qqReplies.length}`, timestamp: "1" }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { ws } = await setupBot(fetchFn);
    ws.emitJson({
      op: OpCode.DISPATCH,
      s: 1,
      t: "C2C_MESSAGE_CREATE",
      d: {
        id: "msg-img-1",
        author: { user_openid: "USER_IMG" },
        content: "",
        timestamp: "1",
        attachments: [{ content_type: "image/png", filename: "shot.png", url: "//multimedia.nt.qq.com.cn/shot.png" }],
      },
    });
    await waitFor(() => qqReplies.length === 1);

    ws.emitJson({ op: OpCode.DISPATCH, s: 2, t: "C2C_MESSAGE_CREATE", d: { id: "msg-img-2", author: { user_openid: "USER_IMG" }, content: "能看清细节吗", timestamp: "2" } });
    await waitFor(() => qqReplies.length === 2);

    const expectedDataUrl = `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`;
    expect(downloadedUrls).toEqual(["https://multimedia.nt.qq.com.cn/shot.png"]);
    expect(llmInputs).toHaveLength(2);
    const turn1ImgParts = (llmInputs[0]![0] as { content: unknown[] }).content;
    expect(turn1ImgParts[0]).toEqual({ type: "input_image", image_url: expectedDataUrl });
    expect((turn1ImgParts[1] as { text?: string }).text).toContain("Current time:");
    expect(JSON.stringify(llmInputs[1]!.slice(0, 1))).toBe(JSON.stringify(llmInputs[0]!));
    expect(qqReplies).toEqual(["这是一张截图。", "是的，就是刚才那张图。"]);
  });

  test("scheduled job runs in user's active session and sends active C2C message without msg_id", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    const llmInputs: unknown[][] = [];
    let turn = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      if (url.endsWith("/responses")) {
        turn += 1;
        llmInputs.push((JSON.parse(String(init?.body)) as { input: unknown[] }).input);
        return new Response(JSON.stringify({
          id: `resp_sch_${turn}`,
          status: "completed",
          output: [{ id: `msg_sch_${turn}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: turn === 1 ? "早安！今天天气不错。" : "记得带件外套哦。" }] }],
        }));
      }
      if (url.includes("/v2/users/USER_SCH/messages")) {
        sentPayloads.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: `qq-sch-${sentPayloads.length}`, timestamp: "1" }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { ws, scheduleStore, executorOptions } = await setupBot(fetchFn, { withSchedule: true });
    const { job } = await scheduleStore!.create({ openid: "USER_SCH", cron: "0 7 * * *", prompt: "跟用户道早安" });

    await runScheduledJob(executorOptions, job, new Date(2026, 11, 4, 7, 0));
    expect(sentPayloads[0]).toEqual({ msg_type: 2, markdown: { content: "早安！今天天气不错。" } });

    ws.emitJson({ op: OpCode.DISPATCH, s: 1, t: "C2C_MESSAGE_CREATE", d: { id: "msg-followup-1", author: { user_openid: "USER_SCH" }, content: "冷吗？", timestamp: "2" } });
    await waitFor(() => sentPayloads.length === 2);

    expect(llmInputs).toHaveLength(2);
    expect(llmInputs[1]!).toHaveLength(3);
    expect(JSON.stringify(llmInputs[1]!.slice(0, 1))).toBe(JSON.stringify(llmInputs[0]!));
    expect(sentPayloads[1]).toEqual({ msg_type: 2, markdown: { content: "记得带件外套哦。" }, msg_id: "msg-followup-1", msg_seq: 1 });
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
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "test-token", expires_in: 7200 }));
      if (url.endsWith("/gateway")) return new Response(JSON.stringify({ url: "wss://mock.qq.test/websocket/" }));
      if (url.includes("/v2/users/USER_SEND_IMG/files")) {
        uploadedFiles.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ file_uuid: `uuid-${uploadedFiles.length}`, file_info: `file-info-img-${uploadedFiles.length}`, ttl: 3600 }));
      }
      if (url.includes("/v2/users/USER_SEND_IMG/messages")) {
        sentMessages.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ id: `qq-img-out-${sentMessages.length}`, timestamp: "1" }));
      }
      if (url.endsWith("/responses")) {
        llmRound += 1;
        if (llmRound === 1) {
          return new Response(JSON.stringify({
            id: "resp_send_img_1",
            status: "completed",
            output: [
              { type: "function_call", call_id: "call_img_local", name: "send_image", arguments: JSON.stringify({ path: "chart.png" }) },
              { type: "function_call", call_id: "call_img_url", name: "send_image", arguments: JSON.stringify({ url: "https://example.com/photo.jpg" }) },
            ],
          }));
        }
        return new Response(JSON.stringify({
          id: "resp_send_img_2",
          status: "completed",
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "" }] }],
        }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { ws } = await setupBot(fetchFn, { monaHome });
    ws.emitJson({ op: OpCode.DISPATCH, s: 1, t: "C2C_MESSAGE_CREATE", d: { id: "msg-send-img-1", author: { user_openid: "USER_SEND_IMG" }, content: "把图发给我", timestamp: "1" } });
    await waitFor(() => llmRound === 2 && sentMessages.length === 2);

    expect(uploadedFiles).toContainEqual({ file_type: 1, file_name: "chart.png", file_data: Buffer.from(pngBytes).toString("base64"), srv_send_msg: false });
    expect(uploadedFiles).toContainEqual({ file_type: 1, url: "https://example.com/photo.jpg", srv_send_msg: false });
    expect(sentMessages.map((m) => m.msg_type)).toEqual([7, 7]);
    expect(sentMessages.map((m) => m.msg_seq)).toEqual([1, 2]);
    expect(sentMessages.map((m) => m.msg_id)).toEqual(["msg-send-img-1", "msg-send-img-1"]);
  });

  test("splitReplyBubbles splits two-part replies on blank or single newline while preserving code fences, lists, and long replies", () => {
    expect(splitReplyBubbles("先睡吧\n\n明早我叫你")).toEqual(["先睡吧", "明早我叫你"]);
    expect(splitReplyBubbles("先睡吧\r\n\r\n\r\n明早我叫你")).toEqual(["先睡吧", "明早我叫你"]);
    expect(splitReplyBubbles("早安呀\n今天降温了记得多穿点")).toEqual(["早安呀", "今天降温了记得多穿点"]);
    expect(splitReplyBubbles("第一段\n\n第二段\n\n第三段")).toEqual(["第一段\n\n第二段\n\n第三段"]);
    expect(splitReplyBubbles("第一行\n第二行\n第三行")).toEqual(["第一行\n第二行\n第三行"]);

    const withCode = "代码在这：\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```";
    expect(splitReplyBubbles(withCode)).toEqual(["代码在这：", "```ts\nconst a = 1;\n\nconst b = 2;\n```"]);
    expect(splitReplyBubbles("代码在这：\n```ts\nconst a = 1;\nconst b = 2;\n```")).toEqual([
      "代码在这：",
      "```ts\nconst a = 1;\nconst b = 2;\n```",
    ]);

    const onlyCodeWithBlanks = "~~~sh\necho 1\n\necho 2\n\necho 3\n~~~";
    expect(splitReplyBubbles(onlyCodeWithBlanks)).toEqual([onlyCodeWithBlanks]);
    expect(splitReplyBubbles("用 ```foo``` 就行\n顺便测一下")).toEqual(["用 ```foo``` 就行", "顺便测一下"]);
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
      if (url.endsWith("/app/getAppAccessToken")) return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
      if (url.includes("/v2/users/") && url.endsWith("/messages")) {
        const body = JSON.parse(String(init?.body)) as { markdown?: { content?: string }; msg_id?: string; msg_seq?: number };
        sentMessages.push({ content: body.markdown?.content, msg_id: body.msg_id, msg_seq: body.msg_seq });
        return new Response(JSON.stringify({ id: `r-${sentMessages.length}`, timestamp: "1" }));
      }
      if (url === "https://api.deepseek.com/responses") {
        if (scenario === "two-bubbles") {
          return new Response(JSON.stringify({ id: "resp_b1", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "好的，知道了\n\n对了你记得早点睡" }] }] }));
        }
        if (scenario === "three-paragraphs") {
          return new Response(JSON.stringify({ id: "resp_b2", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "第一段\n\n第二段\n\n第三段" }] }] }));
        }
        roundInSlotScenario += 1;
        if (roundInSlotScenario <= 4) {
          return new Response(JSON.stringify({
            id: `resp_slot_${roundInSlotScenario}`,
            status: "completed",
            output: [
              { type: "message", role: "assistant", content: [{ type: "output_text", text: `进度 ${roundInSlotScenario}` }] },
              { type: "function_call", call_id: `c_slot_${roundInSlotScenario}`, name: "noop", arguments: "{}" },
            ],
          }));
        }
        return new Response(JSON.stringify({ id: "resp_slot_final", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "搞定了\n\n还剩最后一个槽位不能拆" }] }] }));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    const baseOpts = {
      apiClient: new QQApiClient({ tokenManager, fetchFn }),
      models: makeTestRegistry(fetchFn),
      deepseek: new DeepSeekClient({ apiKey: "sk-test", fetchFn }),
      sessionStore: new SessionStore({ monaHome }),
      openid: "USER_SPLIT",
      logger: silentLogger,
    };

    scenario = "two-bubbles";
    await runC2CAgentTurn({ ...baseOpts, userContent: [{ type: "text", text: "晚安" }], msgId: "msg-split-1" });
    expect(sentMessages).toEqual([
      { content: "好的，知道了", msg_id: "msg-split-1", msg_seq: 1 },
      { content: "对了你记得早点睡", msg_id: "msg-split-1", msg_seq: 2 },
    ]);

    sentMessages.length = 0;
    scenario = "three-paragraphs";
    await runC2CAgentTurn({ ...baseOpts, userContent: [{ type: "text", text: "写长一点" }], msgId: "msg-split-2" });
    expect(sentMessages).toEqual([{ content: "第一段\n\n第二段\n\n第三段", msg_id: "msg-split-2", msg_seq: 1 }]);

    sentMessages.length = 0;
    scenario = "one-slot-left";
    await runC2CAgentTurn({ ...baseOpts, userContent: [{ type: "text", text: "跑四步" }], msgId: "msg-split-3", executeTool: async () => "ok" });
    expect(sentMessages.map((m) => m.msg_seq)).toEqual([1, 2, 3, 4, 5]);
    expect(sentMessages[4]?.content).toBe("搞定了\n\n还剩最后一个槽位不能拆");
  });
});
