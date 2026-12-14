import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { GoogleThinkingLevel, ReasoningEffort } from "./ai/index.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface OpenAIResponsesProviderConfig {
  protocol: "openai-responses";
  baseURL?: string;
  apiKey: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface GoogleProviderConfig {
  protocol: "google";
  baseURL?: string;
  apiKey: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export type ProviderConfig = OpenAIResponsesProviderConfig | GoogleProviderConfig;

export interface ModelEntryConfig {
  provider: string;
  model: string;
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  reasoningEffort?: ReasoningEffort;
  thinkingLevel?: GoogleThinkingLevel;
  thinkingBudget?: number;
  includeThoughts?: boolean;
}

export interface AppConfig {
  logLevel: LogLevel;
  qq: {
    appId: string;
    appSecret: string;
  };
  deepseek: {
    apiKey: string;
  };
  providers: Record<string, ProviderConfig>;
  models: Record<string, ModelEntryConfig>;
  defaultModel: string;
  consolidationModel?: string;
}

export const DEFAULT_CONFIG_PATH = join(homedir(), ".mona", "config.json");

const REASONING_EFFORTS = new Set<ReasoningEffort>(["none", "low", "medium", "high", "max"]);
const GOOGLE_THINKING_LEVELS = new Set<GoogleThinkingLevel>([
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
]);

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid config: ${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requiredString(obj: Record<string, unknown>, key: string, label: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid config: ${label}.${key} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(obj: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Invalid config: ${label}.${key} must be a non-empty string`);
  }
  return value.trim();
}

function optionalNumber(obj: Record<string, unknown>, key: string, label: string): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Invalid config: ${label}.${key} must be a finite number`);
  }
  return value;
}

function optionalPositiveInteger(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid config: ${label}.${key} must be a positive integer`);
  }
  return value;
}

function optionalNonNegativeInteger(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid config: ${label}.${key} must be a non-negative integer`);
  }
  return value;
}

function optionalBoolean(obj: Record<string, unknown>, key: string, label: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`Invalid config: ${label}.${key} must be a boolean`);
  }
  return value;
}

function optionalHeaders(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): Record<string, string> | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  const record = asRecord(value, `${label}.${key}`);
  const headers: Record<string, string> = {};
  for (const [headerKey, headerVal] of Object.entries(record)) {
    if (typeof headerVal !== "string") {
      throw new Error(`Invalid config: ${label}.${key}.${headerKey} must be a string`);
    }
    headers[headerKey] = headerVal;
  }
  return headers;
}

export function parseConfig(raw: unknown): AppConfig {
  const root = asRecord(raw, "root");

  const logLevelRaw =
    typeof root.logLevel === "string" ? root.logLevel.trim().toLowerCase() : "info";
  const logLevel: LogLevel =
    logLevelRaw === "debug" ||
    logLevelRaw === "info" ||
    logLevelRaw === "warn" ||
    logLevelRaw === "error"
      ? logLevelRaw
      : (() => {
          throw new Error(`Invalid config: logLevel must be debug, info, warn, or error`);
        })();

  const qqObj = asRecord(root.qq, "qq");
  const qq = {
    appId: requiredString(qqObj, "appId", "qq"),
    appSecret: requiredString(qqObj, "appSecret", "qq"),
  };

  const deepseekObj = asRecord(root.deepseek, "deepseek");
  const deepseek = {
    apiKey: requiredString(deepseekObj, "apiKey", "deepseek"),
  };

  const providersObj = asRecord(root.providers, "providers");
  const providers: Record<string, ProviderConfig> = {};
  for (const [name, rawProvider] of Object.entries(providersObj)) {
    const trimmedName = name.trim();
    if (!trimmedName) {
      throw new Error("Invalid config: provider name must not be empty");
    }
    const label = `providers.${trimmedName}`;
    const pObj = asRecord(rawProvider, label);
    const protocol = requiredString(pObj, "protocol", label);
    if (protocol !== "openai-responses" && protocol !== "google") {
      throw new Error(
        `Invalid config: ${label}.protocol must be "openai-responses" or "google" (got "${protocol}")`,
      );
    }

    const baseURL = optionalString(pObj, "baseURL", label);
    const apiKey = requiredString(pObj, "apiKey", label);
    const headers = optionalHeaders(pObj, "headers", label);
    const timeoutMs = optionalPositiveInteger(pObj, "timeoutMs", label);

    providers[trimmedName] = {
      protocol,
      apiKey,
      ...(baseURL !== undefined ? { baseURL } : {}),
      ...(headers !== undefined ? { headers } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }

  if (Object.keys(providers).length === 0) {
    throw new Error("Invalid config: providers must define at least one provider");
  }

  const modelsObj = asRecord(root.models, "models");
  const models: Record<string, ModelEntryConfig> = {};
  for (const [alias, rawModel] of Object.entries(modelsObj)) {
    const trimmedAlias = alias.trim();
    if (!trimmedAlias || /\s/.test(trimmedAlias)) {
      throw new Error(`Invalid config: model alias "${alias}" must not be empty or contain whitespace`);
    }
    const label = `models.${trimmedAlias}`;
    const mObj = asRecord(rawModel, label);
    const provider = requiredString(mObj, "provider", label);
    if (!providers[provider]) {
      throw new Error(`Invalid config: ${label}.provider references unknown provider "${provider}"`);
    }
    const model = requiredString(mObj, "model", label);
    const temperature = optionalNumber(mObj, "temperature", label);
    const topP = optionalNumber(mObj, "topP", label);
    const maxOutputTokens = optionalPositiveInteger(mObj, "maxOutputTokens", label);
    const reasoningEffortRaw = optionalString(mObj, "reasoningEffort", label);
    if (
      reasoningEffortRaw !== undefined &&
      !REASONING_EFFORTS.has(reasoningEffortRaw as ReasoningEffort)
    ) {
      throw new Error(
        `Invalid config: ${label}.reasoningEffort must be one of none, low, medium, high, max`,
      );
    }
    const thinkingLevelRaw = optionalString(mObj, "thinkingLevel", label);
    if (
      thinkingLevelRaw !== undefined &&
      !GOOGLE_THINKING_LEVELS.has(thinkingLevelRaw as GoogleThinkingLevel)
    ) {
      throw new Error(
        `Invalid config: ${label}.thinkingLevel must be one of minimal, low, medium, high, xhigh`,
      );
    }
    const thinkingBudget = optionalNonNegativeInteger(mObj, "thinkingBudget", label);
    const includeThoughts = optionalBoolean(mObj, "includeThoughts", label);

    models[trimmedAlias] = {
      provider,
      model,
      ...(temperature !== undefined ? { temperature } : {}),
      ...(topP !== undefined ? { topP } : {}),
      ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
      ...(reasoningEffortRaw !== undefined
        ? { reasoningEffort: reasoningEffortRaw as ReasoningEffort }
        : {}),
      ...(thinkingLevelRaw !== undefined
        ? { thinkingLevel: thinkingLevelRaw as GoogleThinkingLevel }
        : {}),
      ...(thinkingBudget !== undefined ? { thinkingBudget } : {}),
      ...(includeThoughts !== undefined ? { includeThoughts } : {}),
    };
  }

  if (Object.keys(models).length === 0) {
    throw new Error("Invalid config: models must define at least one model");
  }

  const defaultModel = requiredString(root, "defaultModel", "root");
  if (!models[defaultModel]) {
    throw new Error(`Invalid config: defaultModel "${defaultModel}" is not defined in models`);
  }

  const consolidationModel = optionalString(root, "consolidationModel", "root");
  if (consolidationModel !== undefined && !models[consolidationModel]) {
    throw new Error(
      `Invalid config: consolidationModel "${consolidationModel}" is not defined in models`,
    );
  }

  return {
    logLevel,
    qq,
    deepseek,
    providers,
    models,
    defaultModel,
    ...(consolidationModel !== undefined ? { consolidationModel } : {}),
  };
}

export function loadConfig(configPath: string = DEFAULT_CONFIG_PATH): AppConfig {
  let rawText: string;
  try {
    rawText = readFileSync(configPath, "utf8");
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: string }).code === "ENOENT"
    ) {
      throw new Error(
        `Config file not found at ${configPath}. Create it based on config.example.json.`,
        { cause: err },
      );
    }
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Failed to parse JSON config at ${configPath}`, { cause: err });
  }

  return parseConfig(parsed);
}
