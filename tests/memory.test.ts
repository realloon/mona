import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeepSeekClient } from "../src/deepseek/client.ts";
import { consolidateMemory, parseConsolidationOutput } from "../src/memory/consolidate.ts";
import { listUnconsolidatedNotes, markNotesConsolidated } from "../src/memory/notes.ts";
import { MemoryConsolidationScheduler } from "../src/memory/scheduler.ts";
import type { QQGatewayLogger } from "../src/qq/gateway.ts";

const silentLogger: QQGatewayLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mona-memory-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("memory consolidation", () => {
  test("tracks unconsolidated notes by SHA-256 hash across midnight and post-consolidation edits", async () => {
    const home = await makeTempHome();
    await mkdir(join(home, "notes"), { recursive: true });
    await writeFile(join(home, "notes", "2026-12-05.md"), "- Likes pour-over coffee\n", "utf8");
    await writeFile(join(home, "notes", "2026-12-06.md"), "- Staying up late\n", "utf8");

    // Before 04:00 consolidation, both yesterday and today are unconsolidated
    const initial = await listUnconsolidatedNotes(home);
    expect(initial.map((n) => n.filename)).toEqual(["2026-12-05.md", "2026-12-06.md"]);

    await markNotesConsolidated(home, initial, new Date(2026, 11, 6, 4, 0));
    expect(await listUnconsolidatedNotes(home)).toEqual([]);

    // Editing 2026-12-06.md again after 04:00 re-queues only that file
    await writeFile(
      join(home, "notes", "2026-12-06.md"),
      "- Staying up late\n- Planning a trip to Kyoto\n",
      "utf8",
    );
    const afterEdit = await listUnconsolidatedNotes(home);
    expect(afterEdit.map((n) => n.filename)).toEqual(["2026-12-06.md"]);
  });

  test("consolidateMemory updates MEMORY.md, passes tools=[], and skips when nothing is pending", async () => {
    const home = await makeTempHome();
    await mkdir(join(home, "notes"), { recursive: true });
    await writeFile(join(home, "MEMORY.md"), "- Name: Zhen\n", "utf8");
    await writeFile(
      join(home, "notes", "2026-12-06.md"),
      "- Likes oolong tea\n- Debugged screenshot tool\n",
      "utf8",
    );

    const capturedBodies: Array<{ input: string; tools?: unknown[]; instructions?: string }> = [];
    const fetchFn = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as {
        input: string;
        tools?: unknown[];
        instructions?: string;
      };
      capturedBodies.push(body);
      return new Response(
        JSON.stringify({
          id: "resp_cons_1",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "output_text",
                  text: "```json\n" +
                    JSON.stringify({
                      memory: "- Name: Zhen\n- Prefers oolong tea",
                      summary: "补充乌龙茶偏好，过滤调试琐事",
                    }) +
                    "\n```",
                },
              ],
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;

    const deepseek = new DeepSeekClient({
      apiKey: "sk-test",
      defaultTools: [
        {
          type: "function",
          name: "dummy",
          description: "dummy",
          parameters: { type: "object", properties: {} },
        },
      ],
      fetchFn,
    });

    const first = await consolidateMemory({
      deepseek,
      monaHome: home,
      logger: silentLogger,
      now: () => new Date(2026, 11, 6, 4, 0),
    });

    expect(first).toEqual({
      status: "completed",
      processedFiles: ["2026-12-06.md"],
      changed: true,
      summary: "补充乌龙茶偏好，过滤调试琐事",
    });
    expect(capturedBodies.length).toBe(1);
    expect(capturedBodies[0]!.tools).toEqual([]);
    expect(capturedBodies[0]!.input).toContain("Today's local date: 2026-12-06");
    expect(await readFile(join(home, "MEMORY.md"), "utf8")).toBe(
      "- Name: Zhen\n- Prefers oolong tea\n",
    );

    // Second run with no new edits skips without calling API
    const second = await consolidateMemory({
      deepseek,
      monaHome: home,
      logger: silentLogger,
    });
    expect(second.status).toBe("skipped");
    expect(capturedBodies.length).toBe(1);
  });

  test("MemoryConsolidationScheduler triggers once at 04:00 local time", async () => {
    const home = await makeTempHome();
    await mkdir(join(home, "notes"), { recursive: true });
    await writeFile(join(home, "notes", "2026-12-06.md"), "- Note\n", "utf8");

    let apiCalls = 0;
    const fetchFn = (async () => {
      apiCalls += 1;
      return new Response(
        JSON.stringify({
          id: "resp_sched_cons",
          status: "completed",
          output: [
            {
              type: "message",
              role: "assistant",
              content: [
                {
                  type: "output_text",
                  text: JSON.stringify({ memory: "", summary: "无需更新" }),
                },
              ],
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;

    const deepseek = new DeepSeekClient({ apiKey: "sk-test", fetchFn });
    const scheduler = new MemoryConsolidationScheduler({
      deepseek,
      monaHome: home,
      logger: silentLogger,
    });

    expect(await scheduler.tick(new Date(2026, 11, 6, 3, 59))).toBe(false);
    expect(await scheduler.tick(new Date(2026, 11, 6, 4, 0, 5))).toBe(true);
    expect(await scheduler.tick(new Date(2026, 11, 6, 4, 0, 35))).toBe(false);
    expect(apiCalls).toBe(1);
  });

  test("parseConsolidationOutput validates JSON shape", () => {
    expect(
      parseConsolidationOutput('{"memory":"- A","summary":"ok"}'),
    ).toEqual({ memory: "- A", summary: "ok" });
    expect(() => parseConsolidationOutput("not json")).toThrow();
  });
});
