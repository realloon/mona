import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, parseConfig } from "../src/config.ts";
import { ModelRegistry } from "../src/models.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mona-config-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const validRawConfig = {
  logLevel: "debug",
  qq: {
    appId: "qq-app-1",
    appSecret: "qq-secret-1",
  },
  deepseek: {
    apiKey: "sk-ds-tools",
  },
  providers: {
    deepseek: {
      protocol: "openai-responses",
      baseURL: "https://api.deepseek.com",
      apiKey: "sk-ds",
    },
    google: {
      protocol: "google",
      apiKey: "goog-key",
    },
  },
  models: {
    "deepseek-flash": {
      provider: "deepseek",
      model: "deepseek-flash",
    },
    "gemini-flash": {
      provider: "google",
      model: "gemini-2.5-flash",
      thinkingLevel: "low",
    },
  },
  defaultModel: "deepseek-flash",
  consolidationModel: "gemini-flash",
};

describe("config and ModelRegistry", () => {
  test("loads JSON config file and builds ModelRegistry for openai-responses and google", async () => {
    const dir = await makeTempDir();
    const cfgPath = join(dir, "config.json");
    await writeFile(cfgPath, JSON.stringify(validRawConfig, null, 2), "utf8");

    const config = loadConfig(cfgPath);
    expect(config.logLevel).toBe("debug");
    expect(config.defaultModel).toBe("deepseek-flash");
    expect(config.consolidationModel).toBe("gemini-flash");

    const registry = new ModelRegistry(config);
    expect(registry.listModels()).toEqual([
      {
        name: "deepseek-flash",
        provider: "deepseek",
        protocol: "openai-responses",
        modelId: "deepseek-flash",
      },
      {
        name: "gemini-flash",
        provider: "google",
        protocol: "google",
        modelId: "gemini-2.5-flash",
      },
    ]);

    expect(registry.getModel().model.provider).toBe("deepseek");
    expect(registry.getConsolidationModel().model.provider).toBe("google");
    expect(registry.resolveModel("gemini-flash").name).toBe("gemini-flash");
    expect(registry.resolveModel("deleted-model").name).toBe("deepseek-flash");
  });

  test("rejects unsupported protocols and invalid references", () => {
    expect(() =>
      parseConfig({
        ...validRawConfig,
        providers: {
          bad: { protocol: "openai-chat", apiKey: "k" },
        },
      }),
    ).toThrow('protocol must be "openai-responses" or "google"');

    expect(() =>
      parseConfig({
        ...validRawConfig,
        defaultModel: "nonexistent",
      }),
    ).toThrow('defaultModel "nonexistent" is not defined in models');

    expect(() =>
      parseConfig({
        ...validRawConfig,
        models: {
          broken: { provider: "missing-provider", model: "x" },
        },
        defaultModel: "broken",
      }),
    ).toThrow('references unknown provider "missing-provider"');
  });

  test("throws clear error when config file is missing", () => {
    expect(() => loadConfig("/nonexistent/path/mona-config.json")).toThrow("Config file not found");
  });
});
