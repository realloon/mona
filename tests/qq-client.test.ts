import { describe, expect, test } from "bun:test";
import { QQTokenManager } from "../src/qq/auth.ts";
import { QQApiClient, QQApiError } from "../src/qq/client.ts";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function makeSocketError(message: string, code?: string): TypeError {
  const err = new TypeError(message);
  if (code !== undefined) {
    (err as TypeError & { code?: string }).code = code;
  }
  return err;
}

describe("QQApiClient", () => {
  test("retries sendC2CMessage on ECONNRESET with identical payload", async () => {
    const sentBodies: unknown[] = [];
    const warnings: string[] = [];
    let messageCalls = 0;

    const fetchFn = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/app/getAppAccessToken")) {
        return makeJsonResponse({ access_token: "token-1", expires_in: 7200 });
      }
      messageCalls += 1;
      sentBodies.push(JSON.parse(String(init?.body)));
      if (messageCalls === 1) {
        throw makeSocketError(
          "ECONNRESET: The socket connection was closed unexpectedly.",
          "ECONNRESET",
        );
      }
      return makeJsonResponse({ id: "reply-1", timestamp: "123456" });
    }) as unknown as typeof fetch;

    const tokenManager = new QQTokenManager({
      appId: "app-1",
      appSecret: "secret-1",
      retryDelaysMs: [0, 0],
      fetchFn,
    });
    const client = new QQApiClient({
      tokenManager,
      retryDelaysMs: [0, 0],
      logger: { warn: (msg) => warnings.push(msg) },
      fetchFn,
    });

    const res = await client.sendC2CMessage("user-open-id", {
      content: "hello",
      msg_id: "msg-123",
      msg_seq: 2,
    });

    expect(res).toEqual({ id: "reply-1", timestamp: "123456" });
    expect(messageCalls).toBe(2);
    expect(sentBodies).toHaveLength(2);
    expect(sentBodies[0]).toEqual(sentBodies[1]);
    expect(sentBodies[0]).toEqual({
      msg_type: 2,
      markdown: { content: "hello" },
      msg_id: "msg-123",
      msg_seq: 2,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("POST /v2/users/user-open-id/messages");
  });

  test("retries up to max attempts on nested cause code and throws if all fail", async () => {
    let calls = 0;
    const fetchFn = (async (input: string | URL) => {
      if (String(input).endsWith("/app/getAppAccessToken")) {
        return makeJsonResponse({ access_token: "token-1", expires_in: 7200 });
      }
      calls += 1;
      const err = new Error("fetch failed", { cause: { code: "EPIPE" } });
      throw err;
    }) as unknown as typeof fetch;

    const tokenManager = new QQTokenManager({
      appId: "app-1",
      appSecret: "secret-1",
      retryDelaysMs: [0, 0],
      fetchFn,
    });
    const client = new QQApiClient({
      tokenManager,
      retryDelaysMs: [0, 0],
      fetchFn,
    });

    await expect(
      client.sendC2CMessage("user-open-id", { content: "hello" }),
    ).rejects.toThrow("fetch failed");
    expect(calls).toBe(3);
  });

  test("does not retry HTTP 400 QQApiError or TimeoutError", async () => {
    let calls = 0;
    const fetchFn = (async (input: string | URL) => {
      if (String(input).endsWith("/app/getAppAccessToken")) {
        return makeJsonResponse({ access_token: "token-1", expires_in: 7200 });
      }
      calls += 1;
      if (calls === 1) {
        return makeJsonResponse({ code: 40001, message: "bad request" }, 400);
      }
      const timeoutErr = new DOMException("The operation timed out.", "TimeoutError");
      throw timeoutErr;
    }) as unknown as typeof fetch;

    const tokenManager = new QQTokenManager({
      appId: "app-1",
      appSecret: "secret-1",
      retryDelaysMs: [0, 0],
      fetchFn,
    });
    const client = new QQApiClient({
      tokenManager,
      retryDelaysMs: [0, 0],
      fetchFn,
    });

    await expect(
      client.sendC2CMessage("user-open-id", { content: "bad" }),
    ).rejects.toThrow(QQApiError);
    expect(calls).toBe(1);

    await expect(
      client.sendC2CMessage("user-open-id", { content: "timeout" }),
    ).rejects.toThrow("The operation timed out.");
    expect(calls).toBe(2);
  });

  test("still invalidates and refreshes token once on HTTP 401", async () => {
    let tokenCalls = 0;
    let messageCalls = 0;
    const seenAuthHeaders: Array<string | undefined> = [];

    const fetchFn = (async (input: string | URL, init?: RequestInit) => {
      if (String(input).endsWith("/app/getAppAccessToken")) {
        tokenCalls += 1;
        return makeJsonResponse({ access_token: `token-${tokenCalls}`, expires_in: 7200 });
      }
      messageCalls += 1;
      const headers = init?.headers as Record<string, string>;
      seenAuthHeaders.push(headers.Authorization);
      if (messageCalls === 1) {
        return makeJsonResponse({ message: "unauthorized" }, 401);
      }
      return makeJsonResponse({ id: "reply-ok", timestamp: "999" });
    }) as unknown as typeof fetch;

    const tokenManager = new QQTokenManager({
      appId: "app-1",
      appSecret: "secret-1",
      retryDelaysMs: [0, 0],
      fetchFn,
    });
    const client = new QQApiClient({
      tokenManager,
      retryDelaysMs: [0, 0],
      fetchFn,
    });

    const res = await client.sendC2CMessage("user-open-id", { content: "hi" });
    expect(res.id).toBe("reply-ok");
    expect(tokenCalls).toBe(2);
    expect(messageCalls).toBe(2);
    expect(seenAuthHeaders).toEqual(["QQBot token-1", "QQBot token-2"]);
  });
});
