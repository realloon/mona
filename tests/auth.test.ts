import { describe, expect, test } from "bun:test";
import { QQAuthError, QQTokenManager } from "../src/qq/auth.ts";

function makeJsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("QQTokenManager", () => {
  test("caches access token and refreshes within 60s buffer", async () => {
    let now = 1_000_000;
    let calls = 0;

    const fetchFn = (async () => {
      calls += 1;
      return makeJsonResponse({
        access_token: `token-${calls}`,
        expires_in: "120",
      });
    }) as unknown as typeof fetch;

    const manager = new QQTokenManager({
      appId: "app-1",
      appSecret: "secret-1",
      fetchFn,
      now: () => now,
    });

    expect(await manager.getAccessToken()).toBe("token-1");
    expect(calls).toBe(1);

    // 59s elapsed -> 61s remaining (> 60s buffer) -> cached
    now += 59_000;
    expect(await manager.getAccessToken()).toBe("token-1");
    expect(calls).toBe(1);

    // 60s elapsed -> 60s remaining (<= 60s buffer) -> refresh
    now += 1_000;
    expect(await manager.getAccessToken()).toBe("token-2");
    expect(calls).toBe(2);
  });

  test("deduplicates concurrent token fetches", async () => {
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      await Bun.sleep(10);
      return makeJsonResponse({ access_token: "shared-token", expires_in: 7200 });
    }) as unknown as typeof fetch;

    const manager = new QQTokenManager({
      appId: "app-1",
      appSecret: "secret-1",
      fetchFn,
    });

    const [t1, t2, t3] = await Promise.all([
      manager.getAccessToken(),
      manager.getAccessToken(),
      manager.getAccessToken(),
    ]);

    expect(t1).toBe("shared-token");
    expect(t2).toBe("shared-token");
    expect(t3).toBe("shared-token");
    expect(calls).toBe(1);
  });

  test("throws QQAuthError on HTTP 200 business error", async () => {
    const fetchFn = (async () =>
      makeJsonResponse({ code: 100007, message: "appid invalid" }, 200)) as unknown as typeof fetch;

    const manager = new QQTokenManager({
      appId: "bad",
      appSecret: "bad",
      fetchFn,
    });

    await expect(manager.getAccessToken()).rejects.toThrow(QQAuthError);
  });
});
