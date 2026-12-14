import {
  createGoogle,
  createOpenAIResponses,
  type GoogleProvider,
  type LanguageModel,
  type OpenAIResponsesProvider,
} from "./ai/index.ts";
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

export interface CreateModelRegistryOptions {
  fetchFn?: typeof fetch;
}

export class ModelRegistry {
  readonly defaultModelName: string;
  readonly consolidationModelName: string;
  private readonly entries = new Map<string, RegisteredModel>();

  constructor(config: AppConfig, options: CreateModelRegistryOptions = {}) {
    const providerInstances = new Map<
      string,
      | { protocol: "openai-responses"; factory: OpenAIResponsesProvider }
      | { protocol: "google"; factory: GoogleProvider }
    >();

    for (const [providerName, providerConfig] of Object.entries(config.providers)) {
      if (providerConfig.protocol === "openai-responses") {
        providerInstances.set(providerName, {
          protocol: "openai-responses",
          factory: createOpenAIResponses({
            name: providerName,
            baseURL: providerConfig.baseURL,
            apiKey: providerConfig.apiKey,
            headers: providerConfig.headers,
            timeoutMs: providerConfig.timeoutMs,
            fetchFn: options.fetchFn,
          }),
        });
      } else {
        providerInstances.set(providerName, {
          protocol: "google",
          factory: createGoogle({
            name: providerName,
            baseURL: providerConfig.baseURL,
            apiKey: providerConfig.apiKey,
            headers: providerConfig.headers,
            timeoutMs: providerConfig.timeoutMs,
            fetchFn: options.fetchFn,
          }),
        });
      }
    }

    for (const [alias, modelConfig] of Object.entries(config.models)) {
      const providerEntry = providerInstances.get(modelConfig.provider);
      if (!providerEntry) {
        throw new Error(`Unknown provider "${modelConfig.provider}" for model "${alias}"`);
      }

      const model =
        providerEntry.protocol === "openai-responses"
          ? providerEntry.factory(modelConfig.model, {
              temperature: modelConfig.temperature,
              topP: modelConfig.topP,
              maxOutputTokens: modelConfig.maxOutputTokens,
              reasoningEffort: modelConfig.reasoningEffort,
            })
          : providerEntry.factory(modelConfig.model, {
              temperature: modelConfig.temperature,
              topP: modelConfig.topP,
              maxOutputTokens: modelConfig.maxOutputTokens,
              reasoningEffort: modelConfig.reasoningEffort,
              thinkingLevel: modelConfig.thinkingLevel,
              thinkingBudget: modelConfig.thinkingBudget,
              includeThoughts: modelConfig.includeThoughts,
            });

      this.entries.set(alias, {
        name: alias,
        provider: modelConfig.provider,
        protocol: providerEntry.protocol,
        modelId: modelConfig.model,
        model,
      });
    }

    if (!this.entries.has(config.defaultModel)) {
      throw new Error(`Default model "${config.defaultModel}" is not registered`);
    }

    this.defaultModelName = config.defaultModel;
    this.consolidationModelName = config.consolidationModel ?? config.defaultModel;
  }

  listModels(): RegisteredModelInfo[] {
    return Array.from(this.entries.values()).map(({ name, provider, protocol, modelId }) => ({
      name,
      provider,
      protocol,
      modelId,
    }));
  }

  hasModel(name: string): boolean {
    return this.entries.has(name);
  }

  getModel(name: string = this.defaultModelName): RegisteredModel {
    const entry = this.entries.get(name);
    if (!entry) {
      throw new Error(`Unknown model: ${name}`);
    }
    return entry;
  }

  resolveModel(preferredName?: string): RegisteredModel {
    if (preferredName) {
      const found = this.entries.get(preferredName);
      if (found) return found;
    }
    return this.getModel(this.defaultModelName);
  }

  getConsolidationModel(): RegisteredModel {
    return this.getModel(this.consolidationModelName);
  }
}
