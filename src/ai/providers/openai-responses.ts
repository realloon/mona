import { AiApiError } from "../errors.ts";
import { imagePartToUrl } from "../media.ts";
import type {
  AssistantContentPart,
  FinishReason,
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

export interface OpenAIResponsesProviderOptions {
  /** Logical provider name used in metadata and error messages (e.g. "openai", "deepseek"). */
  name?: string;
  baseURL?: string;
  apiKey: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

export interface OpenAIResponsesModelSettings {
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  reasoningEffort?: ReasoningEffort;
}

export interface OpenAIResponsesProvider {
  (modelId: string, settings?: OpenAIResponsesModelSettings): LanguageModel;
}

const DEFAULT_OPENAI_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_TIMEOUT_MS = 60_000;

interface RawErrorPayload {
  error?: {
    message?: string;
    type?: string;
    code?: string | null;
  };
  message?: string;
}

interface RawResponsesOutputMessage {
  id?: string;
  type: "message";
  role: "assistant";
  status?: string;
  content?: Array<
    | { type: "output_text"; text?: string }
    | { type: "refusal"; refusal?: string }
    | { type: string; [key: string]: unknown }
  >;
}

interface RawResponsesReasoningItem {
  id?: string;
  type: "reasoning";
  content?: Array<{ type: string; text?: string }>;
  summary?: Array<{ type: string; text?: string }>;
  encrypted_content?: string;
  [key: string]: unknown;
}

interface RawResponsesFunctionCallItem {
  id?: string;
  type: "function_call";
  call_id?: string;
  name?: string;
  arguments?: string;
  status?: string;
}

type RawResponsesOutputItem =
  | RawResponsesOutputMessage
  | RawResponsesReasoningItem
  | RawResponsesFunctionCallItem
  | { type: string; [key: string]: unknown };

interface RawResponsesUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: {
    cached_tokens?: number;
  };
  output_tokens_details?: {
    reasoning_tokens?: number;
  };
}

interface RawResponsesObject {
  id?: string;
  status?: string;
  model?: string;
  output?: RawResponsesOutputItem[];
  output_text?: string;
  usage?: RawResponsesUsage;
  incomplete_details?: {
    reason?: string;
  } | null;
  error?: {
    code?: string | null;
    message?: string;
  } | null;
}

function getResponsesMeta(
  metadata: ProviderMetadata | undefined,
  providerName: string,
): Record<string, unknown> | undefined {
  const entry = metadata?.openaiResponses;
  if (!entry || entry.provider !== providerName) {
    return undefined;
  }
  return entry;
}

function toResponsesUserParts(content: string | UserContentPart[]): Array<Record<string, unknown>> {
  if (typeof content === "string") {
    return [{ type: "input_text", text: content }];
  }

  return content.map((part) => {
    if (part.type === "text") {
      return { type: "input_text", text: part.text };
    }
    return { type: "input_image", image_url: imagePartToUrl(part) };
  });
}

function toResponsesInputItems(
  messages: readonly ModelMessage[],
  providerName: string,
): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];

  for (const message of messages) {
    if (message.role === "user") {
      items.push({
        type: "message",
        role: "user",
        content: toResponsesUserParts(message.content),
      });
      continue;
    }

    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "reasoning") {
          const meta = getResponsesMeta(part.providerMetadata, providerName);
          if (meta && typeof meta.rawItem === "object" && meta.rawItem !== null) {
            items.push(meta.rawItem as Record<string, unknown>);
          }
          continue;
        }

        if (part.type === "text") {
          const meta = getResponsesMeta(part.providerMetadata, providerName);
          if (meta && typeof meta.rawItem === "object" && meta.rawItem !== null) {
            items.push(meta.rawItem as Record<string, unknown>);
          } else {
            items.push({
              type: "message",
              role: "assistant",
              content: [{ type: "output_text", text: part.text }],
            });
          }
          continue;
        }

        const meta = getResponsesMeta(part.providerMetadata, providerName);
        if (meta && typeof meta.rawItem === "object" && meta.rawItem !== null) {
          items.push(meta.rawItem as Record<string, unknown>);
        } else {
          items.push({
            type: "function_call",
            call_id: part.toolCallId,
            name: part.toolName,
            arguments: part.args,
          });
        }
      }
      continue;
    }

    for (const toolResult of message.content) {
      if (typeof toolResult.output === "string") {
        items.push({
          type: "function_call_output",
          call_id: toolResult.toolCallId,
          output: toolResult.output,
        });
      } else {
        items.push({
          type: "function_call_output",
          call_id: toolResult.toolCallId,
          output: toolResult.output.map((part) =>
            part.type === "text"
              ? { type: "input_text", text: part.text }
              : { type: "input_image", image_url: imagePartToUrl(part) },
          ),
        });
      }
    }
  }

  return items;
}

function toResponsesTools(tools: readonly ToolDefinition[]): Array<Record<string, unknown>> {
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}

function mapFinishReason(raw: RawResponsesObject, hasToolCalls: boolean): FinishReason {
  if (hasToolCalls) return "tool-calls";
  if (raw.status === "completed") return "stop";
  if (raw.status === "incomplete") {
    const reason = raw.incomplete_details?.reason;
    if (reason === "max_output_tokens") return "length";
    if (reason === "content_filter") return "content-filter";
  }
  if (raw.status === "failed") return "error";
  return "other";
}

function mapUsage(usage: RawResponsesUsage | undefined): LanguageModelUsage | undefined {
  if (!usage) return undefined;
  return {
    inputTokens: usage.input_tokens,
    cachedInputTokens: usage.input_tokens_details?.cached_tokens,
    outputTokens: usage.output_tokens,
    reasoningTokens: usage.output_tokens_details?.reasoning_tokens,
    totalTokens: usage.total_tokens,
  };
}

function parseOutputItems(
  raw: RawResponsesObject,
  providerName: string,
): { content: AssistantContentPart[]; text: string; toolCalls: ToolCallPart[] } {
  const content: AssistantContentPart[] = [];
  const textSegments: string[] = [];
  const toolCalls: ToolCallPart[] = [];

  if (Array.isArray(raw.output)) {
    for (const item of raw.output) {
      if (item.type === "reasoning") {
        const r = item as RawResponsesReasoningItem;
        const reasoningText = Array.isArray(r.content)
          ? r.content
              .map((part) => (typeof part.text === "string" ? part.text : ""))
              .filter((s) => s.length > 0)
              .join("\n")
          : undefined;
        const summary = Array.isArray(r.summary)
          ? r.summary
              .map((part) => (typeof part.text === "string" ? part.text : ""))
              .filter((s) => s.length > 0)
          : undefined;
        content.push({
          type: "reasoning",
          ...(reasoningText ? { text: reasoningText } : {}),
          ...(summary && summary.length > 0 ? { summary } : {}),
          providerMetadata: {
            openaiResponses: {
              provider: providerName,
              rawItem: item,
            },
          },
        });
        continue;
      }

      if (item.type === "message") {
        const msg = item as RawResponsesOutputMessage;
        const parts: string[] = [];
        if (Array.isArray(msg.content)) {
          for (const contentPart of msg.content) {
            if (contentPart.type === "output_text" && typeof contentPart.text === "string") {
              parts.push(contentPart.text);
            } else if (contentPart.type === "refusal" && typeof contentPart.refusal === "string") {
              parts.push(contentPart.refusal);
            }
          }
        }
        const joined = parts.join("");
        if (joined.length > 0) {
          textSegments.push(joined);
          content.push({
            type: "text",
            text: joined,
            providerMetadata: {
              openaiResponses: {
                provider: providerName,
                rawItem: item,
              },
            },
          });
        }
        continue;
      }

      if (item.type === "function_call") {
        const fc = item as RawResponsesFunctionCallItem;
        const toolCall: ToolCallPart = {
          type: "tool-call",
          toolCallId: fc.call_id ?? "",
          toolName: fc.name ?? "",
          args: fc.arguments ?? "",
          providerMetadata: {
            openaiResponses: {
              provider: providerName,
              rawItem: item,
            },
          },
        };
        content.push(toolCall);
        toolCalls.push(toolCall);
      }
    }
  }

  let text = textSegments.join("").trim();
  if (!text && typeof raw.output_text === "string") {
    text = raw.output_text.trim();
    if (text && content.length === 0) {
      content.push({ type: "text", text });
    }
  }

  return { content, text, toolCalls };
}

export function createOpenAIResponses(
  providerOptions: OpenAIResponsesProviderOptions,
): OpenAIResponsesProvider {
  const providerName = providerOptions.name?.trim() || "openai-responses";
  const baseURL = (providerOptions.baseURL ?? DEFAULT_OPENAI_BASE_URL).replace(/\/+$/, "");
  const apiKey = providerOptions.apiKey;
  const extraHeaders = providerOptions.headers ?? {};
  const timeoutMs = providerOptions.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const fetchFn = providerOptions.fetchFn ?? fetch;

  return function createModel(
    modelId: string,
    settings: OpenAIResponsesModelSettings = {},
  ): LanguageModel {
    return {
      specificationVersion: "v1",
      provider: providerName,
      modelId,

      async doGenerate(options: LanguageModelCallOptions): Promise<LanguageModelGenerateResult> {
        const temperature = options.temperature ?? settings.temperature;
        const topP = options.topP ?? settings.topP;
        const maxOutputTokens = options.maxOutputTokens ?? settings.maxOutputTokens;
        const reasoningEffort = options.reasoningEffort ?? settings.reasoningEffort;

        const payload: Record<string, unknown> = {
          model: modelId,
          input: toResponsesInputItems(options.messages, providerName),
        };

        if (options.system !== undefined) {
          payload.instructions = options.system;
        }
        if (options.tools !== undefined) {
          payload.tools = toResponsesTools(options.tools);
        }
        if (temperature !== undefined) {
          payload.temperature = temperature;
        }
        if (topP !== undefined) {
          payload.top_p = topP;
        }
        if (maxOutputTokens !== undefined) {
          payload.max_output_tokens = maxOutputTokens;
        }
        if (reasoningEffort !== undefined) {
          payload.reasoning = { effort: reasoningEffort };
        }

        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signal = options.signal
          ? AbortSignal.any([options.signal, timeoutSignal])
          : timeoutSignal;

        const response = await fetchFn(`${baseURL}/responses`, {
          method: "POST",
          headers: {
            ...extraHeaders,
            Authorization: `Bearer ${apiKey}`,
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
                message: `${providerName} POST /responses failed (HTTP ${response.status}): ${text}`,
                status: response.status,
                requestId,
                body: text,
              });
            }
            throw new Error(`${providerName} POST /responses returned non-JSON body: ${text}`);
          }
        }

        if (!response.ok) {
          const errObj = (parsed ?? {}) as RawErrorPayload;
          const code = errObj.error?.code ?? undefined;
          const type = errObj.error?.type ?? undefined;
          const detail = errObj.error?.message ?? errObj.message ?? text;
          const reqSuffix = requestId ? `, requestId=${requestId}` : "";
          throw new AiApiError({
            provider: providerName,
            message: `${providerName} POST /responses failed (HTTP ${response.status}, code=${code ?? "unknown"}${reqSuffix}): ${detail}`,
            status: response.status,
            code,
            type,
            requestId,
            body: text,
          });
        }

        const raw = (parsed ?? {}) as RawResponsesObject;
        if (raw.status === "failed" && raw.error) {
          throw new AiApiError({
            provider: providerName,
            message: `${providerName} response failed (code=${raw.error.code ?? "unknown"}): ${raw.error.message ?? "unknown error"}`,
            status: response.status,
            code: raw.error.code ?? undefined,
            requestId,
            body: text,
          });
        }

        const { content, text: outputText, toolCalls } = parseOutputItems(raw, providerName);

        return {
          content,
          text: outputText,
          toolCalls,
          finishReason: mapFinishReason(raw, toolCalls.length > 0),
          usage: mapUsage(raw.usage),
          response: {
            id: raw.id ?? "",
            modelId: raw.model ?? modelId,
            raw,
          },
        };
      },
    };
  };
}
