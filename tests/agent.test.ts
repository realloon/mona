import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_INSTRUCTIONS } from "../src/agent/prompt.ts";
import { runAgentTurn } from "../src/agent/runner.ts";
import { DeepSeekClient } from "../src/deepseek/client.ts";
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

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("runAgentTurn tool loop", () => {
  test("executes real file tools across rounds, persists verbatim items, and keeps byte-identical prefix", async () => {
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

    const deepseek = new DeepSeekClient({
      apiKey: "sk-test",
      defaultModel: "deepseek-flash",
      defaultTools: tools,
      fetchFn,
    });

    const result = await runAgentTurn({
      deepseek,
      sessionStore,
      sessionId,
      userText: "帮我写一个 memo.txt 并读出来",
      qqMsgId: "qq-1",
      workspace: monaHome,
      logger: silentLogger,
    });

    expect(result.text).toBe("已经写入并读取验证完毕。");
    expect(result.rounds).toBe(3);
    expect(result.hitMaxRounds).toBe(false);

    // File was actually created inside monaHome
    expect(await readFile(join(monaHome, "memo.txt"), "utf8")).toBe("hello from tool\n");

    // Tools and instructions advertised identically on every round
    expect(capturedRequests.length).toBe(3);
    expect(capturedRequests[0]!.instructions).toBe(DEFAULT_INSTRUCTIONS);
    expect(capturedRequests[1]!.instructions).toBe(DEFAULT_INSTRUCTIONS);
    expect(capturedRequests[2]!.instructions).toBe(DEFAULT_INSTRUCTIONS);
    expect(JSON.stringify(capturedRequests[0]!.tools)).toBe(JSON.stringify(tools));
    expect(JSON.stringify(capturedRequests[1]!.tools)).toBe(JSON.stringify(tools));
    expect(JSON.stringify(capturedRequests[2]!.tools)).toBe(JSON.stringify(tools));

    // Byte-identical prefixes across rounds
    const req1 = capturedRequests[0]!.input;
    const req2 = capturedRequests[1]!.input;
    const req3 = capturedRequests[2]!.input;
    expect(JSON.stringify(req2.slice(0, req1.length))).toBe(JSON.stringify(req1));
    expect(JSON.stringify(req3.slice(0, req2.length))).toBe(JSON.stringify(req2));

    // Verify tool outputs fed back to model (no extra time item injected on tool-loop rounds 2..3)
    expect(req1.length).toBe(2);
    expect(req2.length).toBe(4);
    expect(req3.length).toBe(6);
    expect(req2[3]).toEqual({
      type: "function_call_output",
      call_id: "call_write_1",
      output: "Created memo.txt",
    });
    expect(req3[5]).toEqual({
      type: "function_call_output",
      call_id: "call_read_1",
      output: "1: hello from tool",
    });

    // Persisted session JSONL replays byte-identically for next user turn
    const persisted = await sessionStore.loadInputItems(sessionId);
    expect(persisted.length).toBe(7);
    expect(JSON.stringify(persisted.slice(0, req3.length))).toBe(JSON.stringify(req3));
  });

  test("freezes instructions within a tool loop and picks up MEMORY.md edits on the next turn", async () => {
    const monaHome = await makeTempHome();
    await writeFile(join(monaHome, "MONA.md"), "Persona v1", "utf8");
    await writeFile(join(monaHome, "MEMORY.md"), "Memory v1", "utf8");

    const sessionStore = new SessionStore({ monaHome });
    const sessionId = await sessionStore.getOrCreateActiveSession("c2c:u2");
    const seenInstructions: Array<string | undefined> = [];
    let callCount = 0;

    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body)) as { instructions?: string };
      seenInstructions.push(body.instructions);

      if (callCount === 1) {
        return new Response(
          JSON.stringify({
            id: "resp_edit",
            status: "completed",
            output: [
              {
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
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "done" }],
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;

    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });

    // Turn 1: round 1 updates MEMORY.md to "Memory v2", round 2 still uses "Memory v1" (prefix cache intact!)
    await runAgentTurn({
      deepseek,
      sessionStore,
      sessionId,
      userText: "remember this",
      workspace: monaHome,
      logger: silentLogger,
    });

    // Turn 2: picks up "Memory v2" immediately without restarting while keeping MONA.md intact
    await runAgentTurn({
      deepseek,
      sessionStore,
      sessionId,
      userText: "next question",
      workspace: monaHome,
      logger: silentLogger,
    });

    expect(seenInstructions.length).toBe(3);
    expect(seenInstructions[0]).toContain("Persona v1");
    expect(seenInstructions[0]).toContain("Memory v1");
    expect(seenInstructions[1]).toBe(seenInstructions[0]);
    expect(seenInstructions[2]).toContain("Persona v1");
    expect(seenInstructions[2]).toContain("Memory v2");
  });

  test("injects available_skills and executes skill tool end-to-end", async () => {
    const monaHome = await makeTempHome();
    const skillDir = join(monaHome, "skills", "morning-brief");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: morning-brief\ndescription: Prepare a concise morning briefing.\n---\nAlways greet cheerfully.",
      "utf8",
    );

    const sessionStore = new SessionStore({ monaHome });
    const sessionId = await sessionStore.getOrCreateActiveSession("c2c:u3");
    const capturedBodies: Array<{ instructions?: string; input: unknown[] }> = [];
    let round = 0;

    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      round += 1;
      const body = JSON.parse(String(init?.body)) as { instructions?: string; input: unknown[] };
      capturedBodies.push(body);

      if (round === 1) {
        return new Response(
          JSON.stringify({
            id: "resp_skill_1",
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: "call_skill_1",
                name: "skill",
                arguments: JSON.stringify({ name: "morning-brief" }),
              },
            ],
          }),
        );
      }

      return new Response(
        JSON.stringify({
          id: "resp_skill_2",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "早上好！" }],
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;

    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const result = await runAgentTurn({
      deepseek,
      sessionStore,
      sessionId,
      userText: "来份早报",
      workspace: monaHome,
      logger: silentLogger,
    });

    expect(result.text).toBe("早上好！");
    expect(capturedBodies[0]!.instructions).toContain("<available_skills>");
    expect(capturedBodies[0]!.instructions).toContain("<name>morning-brief</name>");
    expect(capturedBodies[1]!.input[3]).toEqual({
      type: "function_call_output",
      call_id: "call_skill_1",
      output: expect.stringContaining("Always greet cheerfully."),
    });
  });

  test("invokes onText for intermediate tool-call rounds that also emit text", async () => {
    const monaHome = await makeTempHome();
    const sessionStore = new SessionStore({ monaHome });
    const sessionId = await sessionStore.getOrCreateActiveSession("c2c:u4");
    const interimTexts: string[] = [];
    let round = 0;

    const fetchFn = (async () => {
      round += 1;
      if (round === 1) {
        return new Response(
          JSON.stringify({
            id: "resp_i1",
            status: "completed",
            output: [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "我先帮你记下来。" }],
              },
              {
                type: "function_call",
                call_id: "call_w",
                name: "write",
                arguments: JSON.stringify({ path: "note.txt", content: "ok" }),
              },
            ],
          }),
        );
      }

      return new Response(
        JSON.stringify({
          id: "resp_i2",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "记好了！" }],
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;

    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const result = await runAgentTurn({
      deepseek,
      sessionStore,
      sessionId,
      userText: "帮我记一下",
      workspace: monaHome,
      onText: (text) => {
        interimTexts.push(text);
      },
      logger: silentLogger,
    });

    expect(interimTexts).toEqual(["我先帮你记下来。"]);
    expect(result.text).toBe("记好了！");
  });

  test("uploads local image on read tool call and feeds input_image back in function_call_output", async () => {
    const monaHome = await makeTempHome();
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x22]);
    await writeFile(join(monaHome, "desktop.png"), pngBytes);

    const sessionStore = new SessionStore({ monaHome });
    const sessionId = await sessionStore.getOrCreateActiveSession("c2c:u5");
    const capturedInputs: unknown[][] = [];
    let responseRound = 0;
    let uploadCalls = 0;

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://api.deepseek.com/files") {
        uploadCalls += 1;
        return new Response(
          JSON.stringify({
            id: "file-api-local-img-1",
            object: "file",
            filename: "desktop.png",
            purpose: "user_data",
          }),
        );
      }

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

    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const result = await runAgentTurn({
      deepseek,
      sessionStore,
      sessionId,
      userText: "帮我看看 desktop.png 里是什么",
      workspace: monaHome,
      logger: silentLogger,
    });

    expect(uploadCalls).toBe(1);
    expect(result.text).toBe("我看到这张桌面截图了。");
    expect(capturedInputs[1]![3]).toEqual({
      type: "function_call_output",
      call_id: "call_read_img",
      output: [
        { type: "input_text", text: "Image file: desktop.png (image/png, 9 B)" },
        { type: "input_image", file_id: "file-api-local-img-1" },
      ],
    });

    // Persisted in session JSONL with lightweight file_id
    const persisted = await sessionStore.loadInputItems(sessionId);
    expect(JSON.stringify(persisted[3])).toBe(JSON.stringify(capturedInputs[1]![3]));
  });

  test("appends standalone time message after user input and computes elapsed time across turns", async () => {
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

    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });

    // Turn 1 at 03:00:00 -> no elapsed line
    await runAgentTurn({
      deepseek,
      sessionStore,
      sessionId,
      userText: "第一句",
      workspace: monaHome,
      now: () => currentNow,
      timeZone: "Asia/Shanghai",
      logger: silentLogger,
    });

    // Turn 2 at 03:15:22 -> elapsed 15m 22s, byte-identical prefix
    currentNow = new Date(2026, 11, 6, 3, 15, 22);
    await runAgentTurn({
      deepseek,
      sessionStore,
      sessionId,
      userText: "第二句",
      workspace: monaHome,
      now: () => currentNow,
      timeZone: "Asia/Shanghai",
      logger: silentLogger,
    });

    const t1Time = capturedInputs[0]![1]!.content![0]!.text!;
    expect(t1Time).toContain("Current time: 2026-12-06T03:00:00");
    expect(t1Time).toContain("[Asia/Shanghai] (Sun)");
    expect(t1Time).not.toContain("Elapsed");

    const t2Time = capturedInputs[1]![4]!.content![0]!.text!;
    expect(t2Time).toContain("Current time: 2026-12-06T03:15:22");
    expect(t2Time).toContain("Elapsed since previous message: 15m 22s");
    expect(JSON.stringify(capturedInputs[1]!.slice(0, 2))).toBe(JSON.stringify(capturedInputs[0]!));
  });

  test("executes web_search and web_fetch end-to-end via DeepSeek Search/Fetch APIs", async () => {
    const monaHome = await makeTempHome();
    const sessionStore = new SessionStore({ monaHome });
    const sessionId = await sessionStore.getOrCreateActiveSession("c2c:u7");
    let responseRound = 0;
    const capturedToolOutputs: string[] = [];

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "https://api.deepseek.com/v1/tools/search") {
        return new Response(
          JSON.stringify({
            results: [
              {
                url: "https://docs.example.com/news",
                title: "Latest News",
                snippet: "Quick snippet",
                summary: "Detailed summary from DeepSeek Search",
                date: "2026-12-07",
              },
            ],
          }),
        );
      }
      if (url === "https://api.deepseek.com/v1/tools/fetch") {
        return new Response(
          JSON.stringify({
            title: "Latest News",
            content: "Full article markdown body.",
          }),
        );
      }

      const body = JSON.parse(String(init?.body)) as {
        input: Array<{ type?: string; output?: string }>;
      };
      for (const item of body.input) {
        if (item.type === "function_call_output" && typeof item.output === "string") {
          capturedToolOutputs.push(item.output);
        }
      }

      responseRound += 1;
      if (responseRound === 1) {
        return new Response(
          JSON.stringify({
            id: "resp_web_1",
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: "call_search_1",
                name: "web_search",
                arguments: JSON.stringify({ queries: ["latest news"] }),
              },
            ],
          }),
        );
      }
      if (responseRound === 2) {
        return new Response(
          JSON.stringify({
            id: "resp_web_2",
            status: "completed",
            output: [
              {
                type: "function_call",
                call_id: "call_fetch_1",
                name: "web_fetch",
                arguments: JSON.stringify({ url: "https://docs.example.com/news" }),
              },
            ],
          }),
        );
      }

      return new Response(
        JSON.stringify({
          id: "resp_web_3",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: "查到了完整正文。" }],
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;

    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const result = await runAgentTurn({
      deepseek,
      sessionStore,
      sessionId,
      userText: "帮我查一下最新新闻",
      workspace: monaHome,
      logger: silentLogger,
    });

    expect(result.text).toBe("查到了完整正文。");
    expect(result.rounds).toBe(3);
    expect(capturedToolOutputs.some((o) => o.includes("Detailed summary from DeepSeek Search"))).toBe(true);
    expect(capturedToolOutputs.some((o) => o.includes("Full article markdown body."))).toBe(true);
  });
});
