import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDefaultTools, executeToolCall } from "../src/tools/index.ts";
import { truncateOutput } from "../src/tools/run.ts";

const tempDirs: string[] = [];

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mona-tools-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("tools", () => {
  test("createDefaultTools includes web_search, web_fetch, run, skill, read, write, patch, speak, send_image, schedule", () => {
    const tools = createDefaultTools();
    expect(tools.every((t) => t.type === "function")).toBe(true);
    const names = tools.map((t) => t.name);
    expect(names).toEqual([
      "web_search",
      "web_fetch",
      "run",
      "skill",
      "read",
      "write",
      "patch",
      "speak",
      "send_image",
      "schedule",
    ]);
  });

  test("write and read handle creation, updates, offset/limit, BOM, and binary rejection", async () => {
    const ws = await makeWorkspace();

    const created = await executeToolCall(
      { callId: "c1", name: "write", arguments: JSON.stringify({ path: "notes/hello.txt", content: "a\nb\nc\n" }) },
      ws,
    );
    expect(created).toBe("Created notes/hello.txt");

    const slice = await executeToolCall(
      { callId: "c2", name: "read", arguments: JSON.stringify({ path: "notes/hello.txt", offset: 2, limit: 1 }) },
      ws,
    );
    expect(slice).toBe("2: b\n[truncated; next offset: 3]");

    // Empty file
    await writeFile(join(ws, "empty.txt"), "", "utf8");
    const emptyRes = await executeToolCall(
      { callId: "c3", name: "read", arguments: JSON.stringify({ path: "empty.txt" }) },
      ws,
    );
    expect(emptyRes).toBe("[empty file]");

    // Preserve UTF-8 BOM on overwrite
    const bomPath = join(ws, "bom.txt");
    await writeFile(bomPath, Buffer.from([0xef, 0xbb, 0xbf, 0x61]));
    const updated = await executeToolCall(
      { callId: "c4", name: "write", arguments: JSON.stringify({ path: "bom.txt", content: "updated" }) },
      ws,
    );
    expect(updated).toBe("Updated bom.txt");
    const rawBom = await readFile(bomPath);
    expect(Array.from(rawBom.subarray(0, 3))).toEqual([0xef, 0xbb, 0xbf]);

    // Reject binary file
    await writeFile(join(ws, "bin.dat"), Buffer.from([0x00, 0x01, 0x02]));
    const binRes = await executeToolCall(
      { callId: "c5", name: "read", arguments: JSON.stringify({ path: "bin.dat" }) },
      ws,
    );
    expect(binRes).toContain("error: read cannot read binary file");

    // Local image returns multimodal input_image output via uploadImage
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x11]);
    await writeFile(join(ws, "preview.png"), pngBytes);
    let uploadedMime = "";
    const imgRes = await executeToolCall(
      { callId: "c6", name: "read", arguments: JSON.stringify({ path: "preview.png" }) },
      ws,
      {
        uploadImage: async ({ contentType }) => {
          uploadedMime = contentType;
          return "file-api-read-1";
        },
      },
    );
    expect(uploadedMime).toBe("image/png");
    expect(imgRes).toEqual([
      { type: "input_text", text: "Image file: preview.png (image/png, 9 B)" },
      { type: "input_image", file_id: "file-api-read-1" },
    ]);
  });

  test("patch supports add, update with anchor & CRLF preservation, delete, and pre-write validation", async () => {
    const ws = await makeWorkspace();
    await writeFile(join(ws, "keep.txt"), "alpha\r\nbeta\r\ngamma\r\n", "utf8");
    await writeFile(join(ws, "drop.txt"), "bye\n", "utf8");

    const patchText = [
      "*** Begin Patch",
      "*** Add File: added.txt",
      "+first",
      "+second",
      "*** Update File: keep.txt",
      "@@ alpha",
      "-beta",
      "+BETA",
      " gamma",
      "*** End of File",
      "*** Delete File: drop.txt",
      "*** End Patch",
    ].join("\n");

    const res = await executeToolCall(
      { callId: "p1", name: "patch", arguments: JSON.stringify({ patchText }) },
      ws,
    );
    expect(res).toBe("Applied patch to 3 files");
    expect(await readFile(join(ws, "added.txt"), "utf8")).toBe("first\nsecond\n");
    expect(await readFile(join(ws, "keep.txt"), "utf8")).toBe("alpha\r\nBETA\r\ngamma\r\n");

    const missingCheck = await executeToolCall(
      { callId: "p2", name: "read", arguments: JSON.stringify({ path: "drop.txt" }) },
      ws,
    );
    expect(missingCheck).toContain("error: read file does not exist");

    // Pre-write validation: failing second op must not apply first op
    const atomicFailPatch = [
      "*** Begin Patch",
      "*** Add File: should-not-exist.txt",
      "+nope",
      "*** Update File: keep.txt",
      "@@",
      "-does-not-match",
      "+x",
      "*** End Patch",
    ].join("\n");

    const failRes = await executeToolCall(
      { callId: "p3", name: "patch", arguments: JSON.stringify({ patchText: atomicFailPatch }) },
      ws,
    );
    expect(failRes).toContain("error: failed to find expected lines");
    const notCreated = await executeToolCall(
      { callId: "p4", name: "read", arguments: JSON.stringify({ path: "should-not-exist.txt" }) },
      ws,
    );
    expect(notCreated).toContain("error: read file does not exist");
  });

  test("run executes command in workspace, reports exit code, and truncates safely by UTF-8 bytes", async () => {
    const ws = await makeWorkspace();

    const ok = await executeToolCall(
      { callId: "r1", name: "run", arguments: JSON.stringify({ command: "printf 'hi-mona' && echo '' && pwd" }) },
      ws,
    );
    expect(ok).toContain("hi-mona");
    expect(ok).toEndWith("[exit code 0]");

    const fail = await executeToolCall(
      { callId: "r2", name: "run", arguments: JSON.stringify({ command: "echo oops >&2; exit 7" }) },
      ws,
    );
    expect(fail).toBe("oops\n[exit code 7]");

    // UTF-8 safe truncation with multibyte CJK characters (3 bytes each)
    const truncated = truncateOutput("你好世界测试", 7);
    expect(truncated).toStartWith("你好\n[output truncated;");
  });

  test("rejects unknown arguments cleanly", async () => {
    const ws = await makeWorkspace();
    const res = await executeToolCall(
      { callId: "e1", name: "run", arguments: JSON.stringify({ command: "echo hi", extra: 1 }) },
      ws,
    );
    expect(res).toBe("error: run does not support argument 'extra'");
  });

  test("speak synthesizes PCM, encodes to SILK v3, and sends voice", async () => {
    const ws = await makeWorkspace();
    const sent: Array<{ bytes: Uint8Array; durationMs: number }> = [];
    let requestedVoice = "";

    const res = await executeToolCall(
      { callId: "s1", name: "speak", arguments: JSON.stringify({ text: "晚安", voice: "tide" }) },
      ws,
      {
        speak: {
          synthesizeSpeech: async (_text, voice) => {
            requestedVoice = voice;
            return new Uint8Array(24_000 * 2); // 1s of 24kHz 16-bit mono PCM
          },
          sendVoice: async (bytes, durationMs) => {
            sent.push({ bytes, durationMs });
          },
        },
      },
    );

    expect(requestedVoice).toBe("tide");
    expect(res).toBe("Sent voice message (1.0s, tide)");
    expect(sent.length).toBe(1);
    expect(Buffer.from(sent[0]!.bytes.subarray(0, 10)).toString("ascii")).toContain("#!SILK_V3");

    const invalidVoice = await executeToolCall(
      { callId: "s2", name: "speak", arguments: JSON.stringify({ text: "hi", voice: "unknown" }) },
      ws,
      {
        speak: {
          synthesizeSpeech: async () => new Uint8Array(0),
          sendVoice: async () => {},
        },
      },
    );
    expect(invalidVoice).toBe("error: speak field 'voice' must be 'stella' or 'tide'");
  });

  test("send_image validates local files and URLs and dispatches both sources", async () => {
    const ws = await makeWorkspace();
    const sent: unknown[] = [];
    const sendImageCtx = {
      sendImage: async (source: unknown) => {
        sent.push(source);
      },
    };

    // Local PNG without extension -> inferred .png via magic bytes
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    await writeFile(join(ws, "shot"), pngBytes);

    const localRes = await executeToolCall(
      { callId: "img1", name: "send_image", arguments: JSON.stringify({ path: "shot" }) },
      ws,
      { sendImage: sendImageCtx },
    );
    expect(localRes).toBe("Sent image shot (9 B)");
    expect(sent[0]).toEqual({ kind: "data", data: pngBytes, filename: "shot.png" });

    // Public URL
    const urlRes = await executeToolCall(
      {
        callId: "img2",
        name: "send_image",
        arguments: JSON.stringify({ url: "https://example.com/cat.jpg" }),
      },
      ws,
      { sendImage: sendImageCtx },
    );
    expect(urlRes).toBe("Sent image from https://example.com/cat.jpg");
    expect(sent[1]).toEqual({ kind: "url", url: "https://example.com/cat.jpg" });

    // Reject non-image file
    await writeFile(join(ws, "fake.png"), "not actually a png", "utf8");
    const fakeRes = await executeToolCall(
      { callId: "img3", name: "send_image", arguments: JSON.stringify({ path: "fake.png" }) },
      ws,
      { sendImage: sendImageCtx },
    );
    expect(fakeRes).toContain("error: send_image file is not a supported image");

    // Reject mutual exclusion & invalid scheme
    const bothRes = await executeToolCall(
      {
        callId: "img4",
        name: "send_image",
        arguments: JSON.stringify({ path: "shot", url: "https://example.com/a.png" }),
      },
      ws,
      { sendImage: sendImageCtx },
    );
    expect(bothRes).toBe("error: send_image accepts either 'path' or 'url', not both");

    const badSchemeRes = await executeToolCall(
      {
        callId: "img5",
        name: "send_image",
        arguments: JSON.stringify({ url: "file:///etc/passwd" }),
      },
      ws,
      { sendImage: sendImageCtx },
    );
    expect(badSchemeRes).toBe("error: send_image field 'url' must use http or https");
  });

  test("web_search merges multi-query results round-robin with dedupe and validates args", async () => {
    const ws = await makeWorkspace();
    const seenQueries: Array<{ query: string; ori_question?: string; count?: number }> = [];

    const webCtx = {
      originalQuestion: "帮我查一下   DeepSeek  最新消息",
      searchWeb: async (params: { query: string; count?: number; ori_question?: string }) => {
        seenQueries.push(params);
        if (params.query === "q1") {
          return {
            results: [
              { url: "https://a.test/1", title: "A1", snippet: "s1", summary: "Summary A1", date: "2026-12-01" },
              { url: "https://shared.test/x", title: "Shared", snippet: "s2", date: null },
            ],
          };
        }
        return {
          results: [
            { url: "https://b.test/1", title: "B1", snippet: "Snippet B1", date: "2026-12-02" },
            { url: "https://shared.test/x", title: "Shared Dup", snippet: "dup", date: null },
            { url: "https://b.test/2", title: "B2", snippet: "Snippet B2", date: null },
          ],
        };
      },
      fetchWeb: async (params: { url: string }) => ({
        title: "Fetched Title",
        content: `Body from ${params.url}`,
      }),
    };

    const output = await executeToolCall(
      {
        callId: "ws1",
        name: "web_search",
        arguments: JSON.stringify({ queries: ["q1", "q2", "q1"], count: 3 }),
      },
      ws,
      { web: webCtx },
    );

    expect(seenQueries).toHaveLength(2);
    expect(seenQueries[0]?.ori_question).toBe("帮我查一下 DeepSeek 最新消息");
    expect(output).toContain("- [A1](https://a.test/1) — Summary A1 (2026-12-01)");
    expect(output).toContain("- [B1](https://b.test/1) — Snippet B1 (2026-12-02)");
    expect(output).toContain("- [Shared](https://shared.test/x) — s2");
    expect(output).not.toContain("Shared Dup");
    expect(output).not.toContain("https://b.test/2");
    expect(output).toContain("Showing the first 3 sources");

    const fetchOutput = await executeToolCall(
      {
        callId: "wf1",
        name: "web_fetch",
        arguments: JSON.stringify({ url: "https://a.test/1" }),
      },
      ws,
      { web: webCtx },
    );
    expect(fetchOutput).toBe("# Fetched Title\nURL: https://a.test/1\n\nBody from https://a.test/1");

    const badFetch = await executeToolCall(
      {
        callId: "wf2",
        name: "web_fetch",
        arguments: JSON.stringify({ url: "file:///etc/passwd" }),
      },
      ws,
      { web: webCtx },
    );
    expect(badFetch).toBe("error: web_fetch only supports http:// and https:// URLs");

    const tooManyQueries = await executeToolCall(
      {
        callId: "ws2",
        name: "web_search",
        arguments: JSON.stringify({ queries: ["1", "2", "3", "4", "5", "6"] }),
      },
      ws,
      { web: webCtx },
    );
    expect(tooManyQueries).toBe("error: web_search accepts at most 5 queries per call");
  });
});
