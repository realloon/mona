import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/session/store.ts";
import type { StoredMessage } from "../src/session/types.ts";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mona-session-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("SessionStore", () => {
  test("persists active session and model preference across restarts", async () => {
    const monaHome = await makeTempHome();
    const store1 = new SessionStore({ monaHome });

    const sessionId = await store1.getOrCreateActiveSession("c2c:user-1");
    expect(await store1.loadStoredMessages(sessionId)).toEqual([]);

    await store1.setActiveModel("c2c:user-1", "gemini-2.5-flash");

    const turn1User: StoredMessage = {
      role: "user",
      content: [{ type: "text", text: "记住数字 42" }],
    };
    const turn1Assistant: StoredMessage = {
      role: "assistant",
      content: [
        {
          type: "text",
          text: "好的，已记住 42。",
          providerMetadata: {
            responses: {
              provider: "deepseek",
              modelId: "deepseek-flash",
              rawItem: {
                id: "msg_1",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "好的，已记住 42。" }],
              },
            },
          },
        },
      ],
    };

    await store1.appendRecords(sessionId, [
      {
        type: "item",
        ts: "2026-12-04T03:00:00.000Z",
        source: "user",
        qqMsgId: "q1",
        message: turn1User,
      },
      {
        type: "item",
        ts: "2026-12-04T03:00:01.000Z",
        source: "assistant",
        responseId: "resp_1",
        message: turn1Assistant,
      },
      {
        type: "usage",
        ts: "2026-12-04T03:00:01.000Z",
        responseId: "resp_1",
        provider: "deepseek",
        model: "deepseek-flash",
        usage: { inputTokens: 10, outputTokens: 8 },
      },
    ]);

    // Simulate process restart with a fresh SessionStore instance
    const store2 = new SessionStore({ monaHome });
    expect(await store2.getOrCreateActiveSession("c2c:user-1")).toBe(sessionId);
    expect(await store2.getActiveModel("c2c:user-1")).toBe("gemini-2.5-flash");

    const replayed = await store2.loadStoredMessages(sessionId);
    expect(JSON.stringify(replayed)).toBe(JSON.stringify([turn1User, turn1Assistant]));
  });

  test("resetSession creates a new empty session, preserves active model, and archives old jsonl", async () => {
    const monaHome = await makeTempHome();
    const store = new SessionStore({ monaHome });

    const firstId = await store.getOrCreateActiveSession("c2c:user-1");
    await store.setActiveModel("c2c:user-1", "gemini-2.5-flash");
    await store.appendRecords(firstId, [
      {
        type: "item",
        ts: "2026-12-04T03:00:00.000Z",
        source: "user",
        message: { role: "user", content: [{ type: "text", text: "old" }] },
      },
    ]);

    const secondId = await store.resetSession("c2c:user-1");
    expect(secondId).not.toBe(firstId);
    expect(await store.getOrCreateActiveSession("c2c:user-1")).toBe(secondId);
    expect(await store.getActiveModel("c2c:user-1")).toBe("gemini-2.5-flash");
    expect(await store.loadStoredMessages(secondId)).toEqual([]);

    const archivedRaw = await readFile(store.getSessionPath(firstId), "utf8");
    expect(archivedRaw).toContain('"text":"old"');
  });
});
