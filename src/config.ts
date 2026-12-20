import type { GeminiThinkingLevel, ReasoningEffort } from "@realloon/ai";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isEnoent } from "./fs.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface ProviderConfig {
  protocol: "responses" | "gemini";
  baseURL?: string;
  apiKey: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface ModelEntryConfig {
  provider: string;
  model: string;
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  reasoningEffort?: ReasoningEffort;
  reasoningSummary?: "auto" | "concise" | "detailed";
  thinkingLevel?: GeminiThinkingLevel;
  thinkingBudget?: number;
  includeThoughts?: boolean;
}

export interface AppConfig {
  logLevel: LogLevel;
  qq: { appId: string; appSecret: string };
  deepseek: { apiKey: string };
  providers: Record<string, ProviderConfig>;
  models: Record<string, ModelEntryConfig>;
  defaultModel: string;
  consolidationModel?: string;
}

export const DEFAULT_CONFIG_PATH = join(homedir(), ".mona", "config.json");

const LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);
const REASONING_EFFORTS = new Set<ReasoningEffort>(["none", "low", "medium", "high", "xhigh", "max"]);
const REASONING_SUMMARIES = new Set(["auto", "concise", "detailed"]);
const THINKING_LEVELS = new Set<GeminiThinkingLevel>(["minimal", "low", "medium", "high", "xhigh"]);

function fail(msg: string): never { throw new Error(`Invalid config: ${msg}`); }

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function reqStr(obj: Record<string, unknown>, key: string, label: string): string {
  const v = obj[key];
  if (typeof v !== "string" || !v.trim()) fail(`${label}.${key} must be a non-empty string`);
  return v.trim();
}

function optStr(obj: Record<string, unknown>, key: string, label: string): string | undefined {
  return obj[key] === undefined ? undefined : reqStr(obj, key, label);
}

function num(obj: Record<string, unknown>, key: string, label: string, kind: "finite" | "posInt" | "nonNegInt"): number | undefined {
  const v = obj[key];
  if (v === undefined) return undefined;
  const ok = typeof v === "number" && (kind === "finite" ? Number.isFinite(v) : Number.isInteger(v) && (kind === "posInt" ? v > 0 : v >= 0));
  if (!ok) fail(`${label}.${key} must be a valid number (${kind})`);
  return v;
}

function compact<T extends object>(obj: T): T {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as T;
}

export function parseConfig(raw: unknown): AppConfig {
  const root = asRecord(raw, "root");
  const rawLogLevel = root.logLevel === undefined ? "info" : reqStr(root, "logLevel", "root").toLowerCase();
  if (!LOG_LEVELS.has(rawLogLevel as LogLevel)) fail("logLevel must be debug, info, warn, or error");
  const logLevel = rawLogLevel as LogLevel;

  const qqObj = asRecord(root.qq, "qq");
  const dsObj = asRecord(root.deepseek, "deepseek");
  const providers: Record<string, ProviderConfig> = {};

  for (const [rawName, rawP] of Object.entries(asRecord(root.providers, "providers"))) {
    const name = rawName.trim();
    if (!name) fail("provider name must not be empty");
    const label = `providers.${name}`;
    const p = asRecord(rawP, label);
    const protocol = reqStr(p, "protocol", label);
    if (protocol !== "responses" && protocol !== "gemini") {
      fail(`${label}.protocol must be "responses" or "gemini" (got "${protocol}")`);
    }
    let headers: Record<string, string> | undefined;
    if (p.headers !== undefined) {
      headers = {};
      for (const [hk, hv] of Object.entries(asRecord(p.headers, `${label}.headers`))) {
        if (typeof hv !== "string") fail(`${label}.headers.${hk} must be a string`);
        headers[hk] = hv;
      }
    }
    providers[name] = compact<ProviderConfig>({
      protocol,
      apiKey: reqStr(p, "apiKey", label),
      baseURL: optStr(p, "baseURL", label),
      headers,
      timeoutMs: num(p, "timeoutMs", label, "posInt"),
    });
  }
  if (!Object.keys(providers).length) fail("providers must define at least one provider");

  const models: Record<string, ModelEntryConfig> = {};
  for (const [rawAlias, rawM] of Object.entries(asRecord(root.models, "models"))) {
    const alias = rawAlias.trim();
    if (!alias || /\s/.test(alias)) fail(`model alias "${rawAlias}" must not be empty or contain whitespace`);
    const label = `models.${alias}`;
    const m = asRecord(rawM, label);
    const provider = reqStr(m, "provider", label);
    if (!providers[provider]) fail(`${label}.provider references unknown provider "${provider}"`);

    const reasoningEffort = optStr(m, "reasoningEffort", label) as ReasoningEffort | undefined;
    if (reasoningEffort && !REASONING_EFFORTS.has(reasoningEffort)) fail(`${label}.reasoningEffort is invalid`);
    const reasoningSummary = optStr(m, "reasoningSummary", label) as ModelEntryConfig["reasoningSummary"];
    if (reasoningSummary && !REASONING_SUMMARIES.has(reasoningSummary)) fail(`${label}.reasoningSummary is invalid`);
    const thinkingLevel = optStr(m, "thinkingLevel", label) as GeminiThinkingLevel | undefined;
    if (thinkingLevel && !THINKING_LEVELS.has(thinkingLevel)) {
      fail(`${label}.thinkingLevel must be one of minimal, low, medium, high, xhigh`);
    }
    const thinkingBudget = num(m, "thinkingBudget", label, "nonNegInt");
    if (thinkingLevel !== undefined && thinkingBudget !== undefined) {
      fail(`${label} cannot set both thinkingLevel and thinkingBudget`);
    }
    if (m.includeThoughts !== undefined && typeof m.includeThoughts !== "boolean") {
      fail(`${label}.includeThoughts must be a boolean`);
    }

    models[alias] = compact<ModelEntryConfig>({
      provider,
      model: reqStr(m, "model", label),
      temperature: num(m, "temperature", label, "finite"),
      topP: num(m, "topP", label, "finite"),
      maxOutputTokens: num(m, "maxOutputTokens", label, "posInt"),
      reasoningEffort,
      reasoningSummary,
      thinkingLevel,
      thinkingBudget,
      includeThoughts: m.includeThoughts,
    });
  }
  if (!Object.keys(models).length) fail("models must define at least one model");

  const defaultModel = reqStr(root, "defaultModel", "root");
  if (!models[defaultModel]) fail(`defaultModel "${defaultModel}" is not defined in models`);
  const consolidationModel = optStr(root, "consolidationModel", "root");
  if (consolidationModel && !models[consolidationModel]) fail(`consolidationModel "${consolidationModel}" is not defined in models`);

  return compact<AppConfig>({
    logLevel,
    qq: { appId: reqStr(qqObj, "appId", "qq"), appSecret: reqStr(qqObj, "appSecret", "qq") },
    deepseek: { apiKey: reqStr(dsObj, "apiKey", "deepseek") },
    providers,
    models,
    defaultModel,
    consolidationModel,
  });
}

export function loadConfig(configPath: string = DEFAULT_CONFIG_PATH): AppConfig {
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (err) {
    if (isEnoent(err)) throw new Error(`Config file not found at ${configPath}. Create it based on config.example.json.`, { cause: err });
    throw err;
  }
  try {
    return parseConfig(JSON.parse(rawText));
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Invalid config:")) throw err;
    throw new Error(`Failed to parse JSON config at ${configPath}`, { cause: err });
  }
}
