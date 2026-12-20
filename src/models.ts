import { createGeminiAPI, createResponsesAPI, type GeminiModelSettings, type Model } from "@realloon/ai";
import type { AppConfig, ModelEntryConfig, ProviderConfig } from "./config.ts";

export interface RegisteredModelInfo {
  name: string;
  provider: string;
  protocol: ProviderConfig["protocol"];
  modelId: string;
}

export interface RegisteredModel extends RegisteredModelInfo {
  model: Model;
}

function toGeminiSettings(m: ModelEntryConfig): GeminiModelSettings {
  const base = {
    temperature: m.temperature,
    topP: m.topP,
    maxOutputTokens: m.maxOutputTokens,
    reasoningEffort: m.reasoningEffort,
    includeThoughts: m.includeThoughts,
  };
  return m.thinkingBudget !== undefined
    ? { ...base, thinkingBudget: m.thinkingBudget }
    : { ...base, thinkingLevel: m.thinkingLevel };
}

export class ModelRegistry {
  readonly defaultModelName: string;
  readonly consolidationModelName: string;
  private readonly entries = new Map<string, RegisteredModel>();

  constructor(config: AppConfig, options: { fetchFn?: typeof fetch } = {}) {
    const factories = new Map<string, { protocol: ProviderConfig["protocol"]; create: (id: string, cfg: ModelEntryConfig) => Model }>();

    for (const [name, p] of Object.entries(config.providers)) {
      const common = { name, baseURL: p.baseURL, apiKey: p.apiKey, headers: p.headers, timeoutMs: p.timeoutMs, fetch: options.fetchFn };
      if (p.protocol === "responses") {
        const api = createResponsesAPI(common);
        factories.set(name, { protocol: p.protocol, create: (id, m) => api(id, m) });
      } else {
        const api = createGeminiAPI(common);
        factories.set(name, { protocol: p.protocol, create: (id, m) => api(id, toGeminiSettings(m)) });
      }
    }

    for (const [alias, m] of Object.entries(config.models)) {
      const f = factories.get(m.provider);
      if (!f) throw new Error(`Unknown provider "${m.provider}" for model "${alias}"`);
      this.entries.set(alias, {
        name: alias,
        provider: m.provider,
        protocol: f.protocol,
        modelId: m.model,
        model: f.create(m.model, m),
      });
    }

    if (!this.entries.has(config.defaultModel)) throw new Error(`Default model "${config.defaultModel}" is not registered`);
    const consolidationName = config.consolidationModel ?? config.defaultModel;
    if (!this.entries.has(consolidationName)) throw new Error(`Consolidation model "${consolidationName}" is not registered`);
    this.defaultModelName = config.defaultModel;
    this.consolidationModelName = consolidationName;
  }

  listModels(): RegisteredModelInfo[] {
    return Array.from(this.entries.values(), ({ name, provider, protocol, modelId }) => ({ name, provider, protocol, modelId }));
  }

  hasModel(name: string): boolean {
    return this.entries.has(name);
  }

  getModel(name: string = this.defaultModelName): RegisteredModel {
    const entry = this.entries.get(name);
    if (!entry) throw new Error(`Unknown model: ${name}`);
    return entry;
  }

  resolveModel(preferredName?: string): RegisteredModel {
    return (preferredName && this.entries.get(preferredName)) || this.getModel(this.defaultModelName);
  }

  getConsolidationModel(): RegisteredModel {
    return this.getModel(this.consolidationModelName);
  }
}
