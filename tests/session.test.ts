import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResponseInputItem } from "../src/deepseek/types.ts";
import { SessionStore } from "../src/session/store.ts";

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
  test("persists active session across store restarts and keeps byte-identical prefixes", async () => {
    const monaHome = await makeTempHome();
    const store1 = new SessionStore({ monaHome });

    const sessionId = await store1.getOrCreateActiveSession("c2c:user-1");
    expect(await store1.loadInputItems(sessionId)).toEqual([]);

    const turn1User: ResponseInputItem = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "记住数字 42" }],
    };
    const turn1Assistant: ResponseInputItem = {
      id: "msg_1",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "好的，已记住 42。", annotations: [] }],
    };

    await store1.appendRecords(sessionId, [
      { type: "item", ts: "2026-12-04T03:00:00.000Z", source: "user", qqMsgId: "q1", item: turn1User },
      {
        type: "item",
        ts: "2026-12-04T03:00:01.000Z",
        source: "assistant",
        responseId: "resp_1",
        item: turn1Assistant,
      },
      {
        type: "usage",
        ts: "2026-12-04T03:00:01.000Z",
        responseId: "resp_1",
        model: "deepseek-flash",
        usage: { input_tokens: 10, output_tokens: 8 },
      },
    ]);

    // Simulate process restart with a fresh SessionStore instance
    const store2 = new SessionStore({ monaHome });
    expect(await store2.getOrCreateActiveSession("c2c:user-1")).toBe(sessionId);

    const replayed = await store2.loadInputItems(sessionId);
    expect(JSON.stringify(replayed)).toBe(JSON.stringify([turn1User, turn1Assistant]));
  });

  test("resetSession creates a new empty session and preserves the archived jsonl", async () => {
    const monaHome = await makeTempHome();
    const store = new SessionStore({ monaHome });

    const firstId = await store.getOrCreateActiveSession("c2c:user-1");
    await store.appendRecords(firstId, [
      {
        type: "item",
        ts: "2026-12-04T03:00:00.000Z",
        source: "user",
        item: { type: "message", role: "user", content: [{ type: "input_text", text: "old" }] },
      },
    ]);

    const secondId = await store.resetSession("c2c:user-1");
    expect(secondId).not.toBe(firstId);
    expect(await store.getOrCreateActiveSession("c2c:user-1")).toBe(secondId);
    expect(await store.loadInputItems(secondId)).toEqual([]);

    // Old session file remains intact on disk
    const archivedRaw = await readFile(store.getSessionPath(firstId), "utf8");
    expect(archivedRaw).toContain('"text":"old"');
  });
});
