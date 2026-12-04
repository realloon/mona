import { describe, expect, test } from "bun:test";
import { QQTokenManager } from "../src/qq/auth.ts";
import { QQApiClient } from "../src/qq/client.ts";
import type { QQGatewayLogger } from "../src/qq/gateway.ts";
import {
  DEFAULT_C2C_PANEL_ITEMS,
  MONA_PANEL_REMARK,
  syncC2CCommandPanel,
} from "../src/qq/panel.ts";

const silentLogger: QQGatewayLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

describe("syncC2CCommandPanel", () => {
  test("creates panel when none exists, skips when unchanged, and updates when items change", async () => {
    const requests: Array<{ method: string; url: string; body?: unknown }> = [];
    let currentRecords: unknown[] = [];

    const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ method, url, body });

      if (url.endsWith("/app/getAppAccessToken")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 7200 }));
      }
      if (method === "GET" && url.includes("/v2/panels?scope=c2c")) {
        return new Response(JSON.stringify({ records: currentRecords, is_end: true }));
      }
      if (method === "POST" && url.endsWith("/v2/panels")) {
        const record = {
          panel_id: "p_001",
          scope: "c2c",
          target_type: "all",
          version: 1,
          panel: { ...(body as { panel: Record<string, unknown> }).panel, version: 1 },
        };
        currentRecords = [record];
        return new Response(JSON.stringify(record));
      }
      if (method === "PUT" && url.endsWith("/v2/panels/p_001")) {
        const record = {
          panel_id: "p_001",
          scope: "c2c",
          target_type: "all",
          version: 2,
          panel: { ...(body as { panel: Record<string, unknown> }).panel, version: 2 },
        };
        currentRecords = [record];
        return new Response(JSON.stringify(record));
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const tokenManager = new QQTokenManager({ appId: "a", appSecret: "s", fetchFn });
    const apiClient = new QQApiClient({ tokenManager, fetchFn });

    // 1. No existing panel -> POST /v2/panels
    const created = await syncC2CCommandPanel(apiClient, silentLogger);
    expect(created).toEqual({ action: "created", panelId: "p_001" });
    const postReq = requests.find((r) => r.method === "POST" && r.url.endsWith("/v2/panels"));
    expect(postReq?.body).toEqual({
      scope: "c2c",
      target_type: "all",
      panel: {
        items: DEFAULT_C2C_PANEL_ITEMS,
        remark: MONA_PANEL_REMARK,
      },
    });

    // 2. Identical panel -> no PUT issued
    const unchanged = await syncC2CCommandPanel(apiClient, silentLogger);
    expect(unchanged).toEqual({ action: "unchanged", panelId: "p_001" });
    expect(requests.filter((r) => r.method === "PUT").length).toBe(0);

    // 3. Updated items -> PUT /v2/panels/p_001 with version
    const updated = await syncC2CCommandPanel(apiClient, silentLogger, [
      ...DEFAULT_C2C_PANEL_ITEMS,
      { type: "command", name: "/status", desc: "查看状态" },
    ]);
    expect(updated).toEqual({ action: "updated", panelId: "p_001" });
    const putReq = requests.find((r) => r.method === "PUT");
    expect(putReq?.url).toBe("https://api.bot.qq.com/v2/panels/p_001");
    expect(putReq?.body).toEqual({
      panel: {
        items: [
          ...DEFAULT_C2C_PANEL_ITEMS,
          { type: "command", name: "/status", desc: "查看状态" },
        ],
        remark: MONA_PANEL_REMARK,
        version: 1,
      },
    });
  });
});
