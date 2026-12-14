import { AiApiError } from "../errors.ts";
import { resolveImagePart } from "../media.ts";
import type {
  AssistantContentPart,
  FinishReason,
  ImagePart,
  LanguageModel,
  LanguageModelCallOptions,
  LanguageModelGenerateResult,
  LanguageModelUsage,
  ModelMessage,
  ProviderMetadata,
  ReasoningEffort,
  ToolCallPart,
  ToolDefinition,
  UserContentPart,
} from "../types.ts";

export type GoogleThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh";

export interface GoogleProviderOptions {
  /** Logical provider name used in metadata and error messages (e.g. "google"). */
  name?: string;
  baseURL?: string;
  apiKey: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface GoogleModelSettings {
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  reasoningEffort?: ReasoningEffort;
  thinkingLevel?: GoogleThinkingLevel;
  thinkingBudget?: number;
  includeThoughts?: boolean;
}

export interface GoogleProvider {
  (modelId: string, settings?: GoogleModelSettings): LanguageModel;
}

const DEFAULT_GOOGLE_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const DEFAULT_TIMEOUT_MS = 60_000;

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: {
    mimeType: string;
    data: string;
  };
  fileData?: {
    mimeType?: string;
    fileUri: string;
  };
  functionCall?: {
    id?: string;
    name: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    id?: string;
    name: string;
    response: Record<string, unknown>;
  };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiCandidate {
  content?: {
    role?: string;
    parts?: GeminiPart[];
  };
  finishReason?: string;
}

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
  cachedContentTokenCount?: number;
  thoughtsTokenCount?: number;
}

interface GeminiGenerateContentResponse {
  responseId?: string;
  modelVersion?: string;
  candidates?: GeminiCandidate[];
  usageMetadata?: GeminiUsageMetadata;
  promptFeedback?: {
    blockReason?: string;
  };
}

interface RawGoogleErrorPayload {
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
  message?: string;
}

function getGoogleMeta(
  metadata: ProviderMetadata | undefined,
  providerName: string,
): Record<string, unknown> | undefined {
  const entry = metadata?.google;
  if (!entry || entry.provider !== providerName) {
    return undefined;
  }
  return entry;
}

function imagePartToGeminiPart(part: ImagePart): GeminiPart {
  const resolved = resolveImagePart(part);
  if (resolved.kind === "url") {
    return {
      fileData: {
        mimeType: resolved.mediaType,
        fileUri: resolved.url,
      },
    };
  }
  return {
    inlineData: {
      mimeType: resolved.mediaType,
      data: resolved.base64,
    },
  };
}

function toGeminiUserParts(content: string | UserContentPart[]): GeminiPart[] {
  if (typeof content === "string") {
    return [{ text: content }];
  }

  return content.map((part) => {
    if (part.type === "text") {
      return { text: part.text };
    }
    return imagePartToGeminiPart(part);
  });
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { raw };
  }
}

function appendContent(contents: GeminiContent[], role: "user" | "model", parts: GeminiPart[]): void {
  if (parts.length === 0) return;
  const last = contents[contents.length - 1];
  if (last && last.role === role) {
    last.parts.push(...parts);
  } else {
    contents.push({ role, parts: [...parts] });
  }
}

function toGeminiContents(messages: readonly ModelMessage[], providerName: string): GeminiContent[] {
  const contents: GeminiContent[] = [];
  const callIdsWithNativeId = new Set<string>();

  for (const message of messages) {
    if (message.role === "user") {
      appendContent(contents, "user", toGeminiUserParts(message.content));
      continue;
    }

    if (message.role === "assistant") {
      const parts: GeminiPart[] = [];
      for (const part of message.content) {
        if (part.type === "reasoning") {
          const meta = getGoogleMeta(part.providerMetadata, providerName);
          if (!meta) continue;
          const geminiPart: GeminiPart = { thought: true };
          if (part.text !== undefined) {
            geminiPart.text = part.text;
          }
          if (typeof meta.thoughtSignature === "string") {
            geminiPart.thoughtSignature = meta.thoughtSignature;
          }
          parts.push(geminiPart);
          continue;
        }

        if (part.type === "text") {
          const meta = getGoogleMeta(part.providerMetadata, providerName);
          const geminiPart: GeminiPart = { text: part.text };
          if (typeof meta?.thoughtSignature === "string") {
            geminiPart.thoughtSignature = meta.thoughtSignature;
          }
          parts.push(geminiPart);
          continue;
        }

        const meta = getGoogleMeta(part.providerMetadata, providerName);
        const hasNativeId = meta?.hasId === true;
        if (hasNativeId) {
          callIdsWithNativeId.add(part.toolCallId);
        }
        const geminiPart: GeminiPart = {
          functionCall: {
            ...(hasNativeId ? { id: part.toolCallId } : {}),
            name: part.toolName,
            args: parseJsonObjectSafe(part.args),
          },
        };
        if (typeof meta?.thoughtSignature === "string") {
          geminiPart.thoughtSignature = meta.thoughtSignature;
        }
        parts.push(geminiPart);
      }

      appendContent(contents, "model", parts);
      continue;
    }

    const toolParts: GeminiPart[] = [];
    for (const toolResult of message.content) {
      const includeId = callIdsWithNativeId.has(toolResult.toolCallId);
      if (typeof toolResult.output === "string") {
        toolParts.push({
          functionResponse: {
            ...(includeId ? { id: toolResult.toolCallId } : {}),
            name: toolResult.toolName,
            response: { output: toolResult.output },
          },
        });
      } else {
        const textSegments: string[] = [];
        const imageParts: GeminiPart[] = [];
        for (const item of toolResult.output) {
          if (item.type === "text") {
            textSegments.push(item.text);
          } else {
            imageParts.push(imagePartToGeminiPart(item));
          }
        }
        toolParts.push({
          functionResponse: {
            ...(includeId ? { id: toolResult.toolCallId } : {}),
            name: toolResult.toolName,
            response: { output: textSegments.join("\n") },
          },
        });
        toolParts.push(...imageParts);
      }
    }

    appendContent(contents, "user", toolParts);
  }

  return contents;
}

function toGeminiTools(tools: readonly ToolDefinition[]): Array<Record<string, unknown>> {
  if (tools.length === 0) return [];
  return [
    {
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parametersJsonSchema: tool.parameters,
      })),
    },
  ];
}

function mapReasoningEffortToThinkingLevel(effort: ReasoningEffort): GoogleThinkingLevel {
  switch (effort) {
    case "none":
      return "minimal";
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "max":
      return "xhigh";
  }
}

function mapFinishReason(rawReason: string | undefined, hasToolCalls: boolean): FinishReason {
  if (hasToolCalls) return "tool-calls";
  switch (rawReason) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content-filter";
    default:
      return "other";
  }
}

function mapUsage(usage: GeminiUsageMetadata | undefined): LanguageModelUsage | undefined {
  if (!usage) return undefined;
  const outputTokens =
    usage.candidatesTokenCount !== undefined || usage.thoughtsTokenCount !== undefined
      ? (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0)
      : undefined;
  return {
    inputTokens: usage.promptTokenCount,
    cachedInputTokens: usage.cachedContentTokenCount,
    outputTokens,
    reasoningTokens: usage.thoughtsTokenCount,
    totalTokens: usage.totalTokenCount,
  };
}

function parseGeminiResponse(
  raw: GeminiGenerateContentResponse,
  providerName: string,
): {
  content: AssistantContentPart[];
  text: string;
  toolCalls: ToolCallPart[];
  finishReason: FinishReason;
} {
  const candidate = raw.candidates?.[0];
  const rawParts = candidate?.content?.parts ?? [];
  const content: AssistantContentPart[] = [];
  const textSegments: string[] = [];
  const toolCalls: ToolCallPart[] = [];

  for (const part of rawParts) {
    if (part.thought === true) {
      content.push({
        type: "reasoning",
        ...(typeof part.text === "string" ? { text: part.text } : {}),
        providerMetadata: {
          google: {
            provider: providerName,
            ...(typeof part.thoughtSignature === "string"
              ? { thoughtSignature: part.thoughtSignature }
              : {}),
          },
        },
      });
      continue;
    }

    if (part.functionCall) {
      const hasId = typeof part.functionCall.id === "string" && part.functionCall.id.length > 0;
      const toolCallId = hasId ? part.functionCall.id! : `call_${crypto.randomUUID()}`;
      const toolCall: ToolCallPart = {
        type: "tool-call",
        toolCallId,
        toolName: part.functionCall.name,
        args: JSON.stringify(part.functionCall.args ?? {}),
        providerMetadata: {
          google: {
            provider: providerName,
            hasId,
            ...(typeof part.thoughtSignature === "string"
              ? { thoughtSignature: part.thoughtSignature }
              : {}),
          },
        },
      };
      content.push(toolCall);
      toolCalls.push(toolCall);
      continue;
    }

    if (typeof part.text === "string") {
      textSegments.push(part.text);
      content.push({
        type: "text",
        text: part.text,
        ...(typeof part.thoughtSignature === "string"
          ? {
              providerMetadata: {
                google: {
                  provider: providerName,
                  thoughtSignature: part.thoughtSignature,
                },
              },
            }
          : {}),
      });
    }
  }

  return {
    content,
    text: textSegments.join("").trim(),
    toolCalls,
    finishReason: mapFinishReason(candidate?.finishReason, toolCalls.length > 0),
  };
}

export function createGoogle(providerOptions: GoogleProviderOptions): GoogleProvider {
  const providerName = providerOptions.name?.trim() || "google";
  const baseURL = (providerOptions.baseURL ?? DEFAULT_GOOGLE_BASE_URL).replace(/\/+$/, "");
  const apiKey = providerOptions.apiKey;
  const extraHeaders = providerOptions.headers ?? {};
  const timeoutMs = providerOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = providerOptions.fetchFn ?? fetch;

  return function createModel(modelId: string, settings: GoogleModelSettings = {}): LanguageModel {
    const normalizedModel = modelId.replace(/^models\//, "");

    return {
      specificationVersion: "v1",
      provider: providerName,
      modelId: normalizedModel,

      async doGenerate(options: LanguageModelCallOptions): Promise<LanguageModelGenerateResult> {
        const temperature = options.temperature ?? settings.temperature;
        const topP = options.topP ?? settings.topP;
        const maxOutputTokens = options.maxOutputTokens ?? settings.maxOutputTokens;
        const reasoningEffort = options.reasoningEffort ?? settings.reasoningEffort;

        const googleCallOpts = options.providerOptions?.google;
        const thinkingBudget =
          (googleCallOpts?.thinkingBudget as number | undefined) ?? settings.thinkingBudget;
        const explicitThinkingLevel =
          (googleCallOpts?.thinkingLevel as GoogleThinkingLevel | undefined) ??
          settings.thinkingLevel;
        const thinkingLevel =
          explicitThinkingLevel ??
          (thinkingBudget === undefined && reasoningEffort !== undefined
            ? mapReasoningEffortToThinkingLevel(reasoningEffort)
            : undefined);
        const includeThoughts =
          (googleCallOpts?.includeThoughts as boolean | undefined) ?? settings.includeThoughts;

        const payload: Record<string, unknown> = {
          contents: toGeminiContents(options.messages, providerName),
        };

        if (options.system !== undefined && options.system.length > 0) {
          payload.systemInstruction = {
            parts: [{ text: options.system }],
          };
        }

        if (options.tools !== undefined && options.tools.length > 0) {
          payload.tools = toGeminiTools(options.tools);
        }

        const generationConfig: Record<string, unknown> = {};
        if (temperature !== undefined) generationConfig.temperature = temperature;
        if (topP !== undefined) generationConfig.topP = topP;
        if (maxOutputTokens !== undefined) generationConfig.maxOutputTokens = maxOutputTokens;

        const thinkingConfig: Record<string, unknown> = {};
        if (thinkingLevel !== undefined) thinkingConfig.thinkingLevel = thinkingLevel;
        if (thinkingBudget !== undefined) thinkingConfig.thinkingBudget = thinkingBudget;
        if (includeThoughts !== undefined) thinkingConfig.includeThoughts = includeThoughts;
        if (Object.keys(thinkingConfig).length > 0) {
          generationConfig.thinkingConfig = thinkingConfig;
        }

        if (Object.keys(generationConfig).length > 0) {
          payload.generationConfig = generationConfig;
        }

        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = options.signal
          ? AbortSignal.any([options.signal, timeoutSignal])
          : timeoutSignal;

        const url = `${baseURL}/models/${encodeURIComponent(normalizedModel)}:generateContent`;
        const response = await fetchFn(url, {
          method: "POST",
          headers: {
            ...extraHeaders,
            "x-goog-api-key": apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(payload),
          signal,
        });

        const text = await response.text();
        const requestId = response.headers.get("x-request-id") ?? undefined;

        let parsed: unknown;
        if (text.length > 0) {
          try {
            parsed = JSON.parse(text);
          } catch {
            if (!response.ok) {
              throw new AiApiError({
                provider: providerName,
                message: `${providerName} POST :generateContent failed (HTTP ${response.status}): ${text}`,
                status: response.status,
                requestId,
                body: text,
              });
            }
            throw new Error(`${providerName} POST :generateContent returned non-JSON body: ${text}`);
          }
        }

        if (!response.ok) {
          const errObj = (parsed ?? {}) as RawGoogleErrorPayload;
          const code = errObj.error?.status ?? (errObj.error?.code ? String(errObj.error.code) : undefined);
          const detail = errObj.error?.message ?? errObj.message ?? text;
          const reqSuffix = requestId ? `, requestId=${requestId}` : "";
          throw new AiApiError({
            provider: providerName,
            message: `${providerName} POST :generateContent failed (HTTP ${response.status}, code=${code ?? "unknown"}${reqSuffix}): ${detail}`,
            status: response.status,
            code,
            requestId,
            body: text,
          });
        }

        const raw = (parsed ?? {}) as GeminiGenerateContentResponse;
        const { content, text: outputText, toolCalls, finishReason } = parseGeminiResponse(
          raw,
          providerName,
        );

        return {
          content,
          text: outputText,
          toolCalls,
          finishReason,
          usage: mapUsage(raw.usageMetadata),
          response: {
            id: raw.responseId ?? crypto.randomUUID(),
            modelId: raw.modelVersion ?? normalizedModel,
            raw,
          },
        };
      },
    };
  };
}
