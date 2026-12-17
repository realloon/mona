import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_INSTRUCTIONS } from "../src/agent/prompt.ts";
import { runAgentTurn } from "../src/agent/runner.ts";
import { createResponsesAPI } from "@realloon/ai";
import type { QQGatewayLogger } from "../src/qq/gateway.ts";
import { SessionStore } from "../src/session/store.ts";
import { createDefaultTools } from "../src/tools/index.ts";

const silentLogger: QQGatewayLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mona-agent-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeTestModel(fetchFn: typeof fetch) {
  const provider = createResponsesAPI({
    name: "deepseek",
    baseURL: "https://api.deepseek.com",
    apiKey: "sk-test",
    fetch: fetchFn,
  });
  return provider("deepseek-flash");
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("runAgentTurn tool loop", () => {
  test("executes real file tools across rounds, persists messages, and keeps byte-identical prefix", async () => {
    const monaHome = await makeTempHome();
    const sessionStore = new SessionStore({ monaHome });
    const sessionId = await sessionStore.getOrCreateActiveSession("c2c:u1");
    const tools = createDefaultTools();

    const capturedRequests: Array<{
      model: string;
      instructions?: string;
      input: unknown[];
      tools?: unknown[];
    }> = [];
    let callCount = 0;

    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body)) as {
        model: string;
        instructions?: string;
        input: unknown[];
        tools?: unknown[];
      };
      capturedRequests.push(body);

      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            id: "resp_1",
            status: "completed",
            model: "deepseek-flash",
            output: [
              {
                id: "fc_1",
                type: "function_call",
                call_id: "call_write_1",
                name: "write",
                arguments: JSON.stringify({ path: "memo.txt", content: "hello from tool\n" }),
              },
            ],
            usage: { input_tokens: 100, output_tokens: 20 },
          }),
        );
      }

      if (callCount === 2) {
        return new Response(
          JSON.stringify({
            id: "resp_2",
            status: "completed",
            model: "deepseek-flash",
            output: [
              {
                id: "fc_2",
                type: "function_call",
                call_id: "call_read_1",
                name: "read",
                arguments: JSON.stringify({ path: "memo.txt" }),
              },
            ],
            usage: {
              input_tokens: 140,
              output_tokens: 15,
              input_tokens_details: { cached_tokens: 100 },
            },
          }),
        );
      }

      return new Response(
        JSON.stringify({
          id: "resp_3",
          status: "completed",
          model: "deepseek-flash",
          output: [
            {
              id: "msg_3",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "已经写入并读取验证完毕。" }],
            },
          ],
          usage: {
            input_tokens: 180,
            output_tokens: 12,
            input_tokens_details: { cached_tokens: 140 },
          },
        }),
      );
    }) as unknown as typeof fetch;

    const model = makeTestModel(fetchFn);

    const result = await runAgentTurn({
      model,
      sessionStore,
      sessionId,
      userText: "帮我写一个 memo.txt 并读出来",
      qqMsgId: "qq-1",
      workspace: monaHome,
      tools,
      logger: silentLogger,
    });

    expect(result.text).toBe("已经写入并读取验证完毕。");
    expect(result.rounds).toBe(3);
    expect(result.hitMaxRounds).toBe(false);
    expect(await readFile(join(monaHome, "memo.txt"), "utf8")).toBe("hello from tool\n");

    const expectedWireTools = tools.map((t) => ({ type: "function", ...t }));
    expect(capturedRequests.length).toBe(3);
    expect(capturedRequests[0]!.instructions).toBe(DEFAULT_INSTRUCTIONS);
    expect(capturedRequests[1]!.instructions).toBe(DEFAULT_INSTRUCTIONS);
    expect(capturedRequests[2]!.instructions).toBe(DEFAULT_INSTRUCTIONS);
    expect(JSON.stringify(capturedRequests[0]!.tools)).toBe(JSON.stringify(expectedWireTools));

    const req1 = capturedRequests[0]!.input;
    const req2 = capturedRequests[1]!.input;
    const req3 = capturedRequests[2]!.input;
    expect(JSON.stringify(req2.slice(0, req1.length))).toBe(JSON.stringify(req1));
    expect(JSON.stringify(req3.slice(0, req2.length))).toBe(JSON.stringify(req2));

    // Single user message (with embedded time part), then assistant/tool items per round
    expect(req1.length).toBe(1);
    expect(req2.length).toBe(3);
    expect(req3.length).toBe(5);
    expect(req2[2]).toEqual({
      type: "function_call_output",
      call_id: "call_write_1",
      output: "Created memo.txt",
    });
    expect(req3[4]).toEqual({
      type: "function_call_output",
      call_id: "call_read_1",
      output: "1: hello from tool",
    });

    const persisted = await sessionStore.loadStoredMessages(sessionId);
    expect(persisted.length).toBe(6);
  });

  test("keeps system prompt static and appends only changed context deltas at tail for full-prefix cache hits", async () => {
    const monaHome = await makeTempHome();
    await writeFile(join(monaHome, "MONA.md"), "Persona v1", "utf8");
    await writeFile(join(monaHome, "MEMORY.md"), "Memory v1", "utf8");

    const sessionStore = new SessionStore({ monaHome });
    const sessionId = await sessionStore.getOrCreateActiveSession("c2c:u2");
    const captured: Array<{ instructions?: string; input: unknown[] }> = [];
    let callCount = 0;

    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body)) as { instructions?: string; input: unknown[] };
      captured.push(body);

      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            id: "resp_edit",
            status: "completed",
            output: [
              {
                id: "fc_edit_mem",
                type: "function_call",
                call_id: "call_edit_memory",
                name: "write",
                arguments: JSON.stringify({ path: "MEMORY.md", content: "Memory v2" }),
              },
            ],
          }),
        );
      }

      return new Response(
        JSON.stringify({
          id: `resp_${callCount}`,
          status: "completed",
          output: [
            {
              id: `msg_${callCount}`,
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: `done-${callCount}` }],
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;

    const model = makeTestModel(fetchFn);

    // Turn 1: injects initial MONA.md + MEMORY.md in user message, edits MEMORY.md in round 1
    await runAgentTurn({
      model,
      sessionStore,
      sessionId,
      userText: "remember this",
      workspace: monaHome,
      logger: silentLogger,
    });

    // Turn 2: appends ONLY updated MEMORY.md at tail; system & entire Turn 1 history stay byte-identical
    await runAgentTurn({
      model,
      sessionStore,
      sessionId,
      userText: "next question",
      workspace: monaHome,
      logger: silentLogger,
    });

    // Turn 3: nothing changed on disk -> 0 context blocks appended; entire Turn 1..2 history byte-identical
    await runAgentTurn({
      model,
      sessionStore,
      sessionId,
      userText: "third question",
      workspace: monaHome,
      logger: silentLogger,
    });

    expect(captured).toHaveLength(4);
    for (const req of captured) {
      expect(req.instructions).toBe(DEFAULT_INSTRUCTIONS);
    }

    // Strict byte-identical prefix across EVERY request in the session!
    expect(JSON.stringify(captured[1]!.input.slice(0, captured[0]!.input.length))).toBe(JSON.stringify(captured[0]!.input));
    expect(JSON.stringify(captured[2]!.input.slice(0, captured[1]!.input.length))).toBe(JSON.stringify(captured[1]!.input));
    expect(JSON.stringify(captured[3]!.input.slice(0, captured[2]!.input.length))).toBe(JSON.stringify(captured[2]!.input));

    // Turn 1 user message has [MONA v1, MEMORY v1, user text, time]
    const t1Parts = (captured[0]!.input[0] as { content: Array<{ text: string }> }).content.map((p) => p.text);
    expect(t1Parts).toHaveLength(4);
    expect(t1Parts[0]).toContain("Persona v1");
    expect(t1Parts[1]).toContain("Memory v1");
    expect(t1Parts[2]).toBe("remember this");

    // Turn 2 user message has ONLY [updated MEMORY v2, user text, time] (no duplicate MONA.md)
    const t2Parts = (captured[2]!.input[captured[2]!.input.length - 1] as { content: Array<{ text: string }> }).content.map((p) => p.text);
    expect(t2Parts).toHaveLength(3);
    expect(t2Parts[0]).toContain("Memory v2");
    expect(t2Parts[0]).toContain("supersedes");
    expect(t2Parts[0]).not.toContain("Persona v1");
    expect(t2Parts[1]).toBe("next question");

    // Turn 3 user message has NO context blocks: [user text, time]
    const t3Parts = (captured[3]!.input[captured[3]!.input.length - 1] as { content: Array<{ text: string }> }).content.map((p) => p.text);
    expect(t3Parts).toHaveLength(2);
    expect(t3Parts[0]).toBe("third question");
  });

  test("snapshots local image on read tool call into immutable media store so overwriting source preserves prefix", async () => {
    const monaHome = await makeTempHome();
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x22]);
    await writeFile(join(monaHome, "desktop.png"), pngBytes);

    const sessionStore = new SessionStore({ monaHome });
    const sessionId = await sessionStore.getOrCreateActiveSession("c2c:u5");
    const capturedInputs: unknown[][] = [];
    let responseRound = 0;

    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      responseRound += 1;
      const body = JSON.parse(String(init?.body)) as { input: unknown[] };
      capturedInputs.push(body.input);

      if (responseRound === 1) {
        return new Response(
          JSON.stringify({
            id: "resp_rimg_1",
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: "call_read_img",
                name: "read",
                arguments: JSON.stringify({ path: "desktop.png" }),
              },
            ],
          }),
        );
      }

      return new Response(
        JSON.stringify({
          id: "resp_rimg_2",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "我看到这张桌面截图了。" }],
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;

    const model = makeTestModel(fetchFn);
    const result = await runAgentTurn({
      model,
      sessionStore,
      sessionId,
      userText: "帮我看看 desktop.png 里是什么",
      workspace: monaHome,
      logger: silentLogger,
    });

    expect(result.text).toBe("我看到这张桌面截图了。");
    expect(capturedInputs[1]![2]).toEqual({
      type: "function_call_output",
      call_id: "call_read_img",
      output: [
        { type: "input_text", text: "Image file: desktop.png (image/png, 9 B)" },
        {
          type: "input_image",
          image_url: `data:image/png;base64,${Buffer.from(pngBytes).toString("base64")}`,
        },
      ],
    });

    // Overwriting original desktop.png must NOT mutate historical turn's snapshotted image bytes
    await writeFile(join(monaHome, "desktop.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x99]));
    const persisted = await sessionStore.loadStoredMessages(sessionId);
    const storedToolPart = (persisted[2] as { content: Array<{ output: Array<{ type: string; path?: string }> }> }).content[0]!;
    const storedImgPath = storedToolPart.output[1]!.path!;
    expect(storedImgPath).toStartWith(join(monaHome, "media"));
    expect(new Uint8Array(await readFile(storedImgPath))).toEqual(pngBytes);
  });

  test("appends time context as final part of user message and computes elapsed time across turns", async () => {
    const monaHome = await makeTempHome();
    const sessionStore = new SessionStore({ monaHome });
    const sessionId = await sessionStore.getOrCreateActiveSession("c2c:u6");
    const capturedInputs: Array<Array<{ role?: string; content?: Array<{ text?: string }> }>> = [];

    let currentNow = new Date(2026, 11, 6, 3, 0, 0);
    let turn = 0;

    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      turn += 1;
      const body = JSON.parse(String(init?.body)) as {
        input: Array<{ role?: string; content?: Array<{ text?: string }> }>;
      };
      capturedInputs.push(body.input);

      return new Response(
        JSON.stringify({
          id: `resp_time_${turn}`,
          status: "completed",
          output: [
            {
              id: `msg_time_${turn}`,
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: `ok-${turn}` }],
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;

    const model = makeTestModel(fetchFn);

    await runAgentTurn({
      model,
      sessionStore,
      sessionId,
      userText: "第一句",
      workspace: monaHome,
      now: () => currentNow,
      timeZone: "Asia/Shanghai",
      logger: silentLogger,
    });

    currentNow = new Date(2026, 11, 6, 3, 15, 22);
    await runAgentTurn({
      model,
      sessionStore,
      sessionId,
      userText: "第二句",
      workspace: monaHome,
      now: () => currentNow,
      timeZone: "Asia/Shanghai",
      logger: silentLogger,
    });

    expect(capturedInputs[0]!).toHaveLength(1);
    expect(capturedInputs[0]![0]!.content![0]!.text).toBe("第一句");
    const t1Time = capturedInputs[0]![0]!.content![1]!.text!;
    expect(t1Time).toContain("Current time: 2026-12-06T03:00:00");
    expect(t1Time).toContain("[Asia/Shanghai] (Sun)");
    expect(t1Time).not.toContain("Elapsed");

    expect(capturedInputs[1]!).toHaveLength(3);
    expect(capturedInputs[1]![2]!.content![0]!.text).toBe("第二句");
    const t2Time = capturedInputs[1]![2]!.content![1]!.text!;
    expect(t2Time).toContain("Current time: 2026-12-06T03:15:22");
    expect(t2Time).toContain("Elapsed since previous message: 15m 22s");
    expect(JSON.stringify(capturedInputs[1]!.slice(0, 1))).toBe(JSON.stringify(capturedInputs[0]!));
  });
});
