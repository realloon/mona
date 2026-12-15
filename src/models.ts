import { createGoogle, createOpenAIResponses, type LanguageModel } from "./ai/index.ts";
import type { AppConfig, ProviderConfig } from "./config.ts";

export interface RegisteredModelInfo {
  name: string;
  provider: string;
  protocol: ProviderConfig["protocol"];
  modelId: string;
}

export interface RegisteredModel extends RegisteredModelInfo {
  model: LanguageModel;
}

export class ModelRegistry {
  readonly defaultModelName: string;
  readonly consolidationModelName: string;
  private readonly entries = new Map<string, RegisteredModel>();

  constructor(config: AppConfig, options: { fetchFn?: typeof fetch } = {}) {
    const factories = new Map<string, { protocol: ProviderConfig["protocol"]; create: (id: string, cfg: AppConfig["models"][string]) => LanguageModel }>();

    for (const [name, p] of Object.entries(config.providers)) {
      const common = { name, baseURL: p.baseURL, apiKey: p.apiKey, headers: p.headers, timeoutMs: p.timeoutMs, fetchFn: options.fetchFn };
      if (p.protocol === "openai-responses") {
        const provider = createOpenAIResponses(common);
        factories.set(name, { protocol: p.protocol, create: (id, m) => provider(id, m) });
      } else {
        const provider = createGoogle(common);
        factories.set(name, { protocol: p.protocol, create: (id, m) => provider(id, m) });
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
    this.defaultModelName = config.defaultModel;
    this.consolidationModelName = config.consolidationModel ?? config.defaultModel;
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
