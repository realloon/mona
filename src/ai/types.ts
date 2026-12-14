export type ProviderMetadata = Record<string, Record<string, unknown>>;

export type ReasoningEffort = "none" | "low" | "medium" | "high" | "max";

export type FinishReason =
  | "stop"
  | "tool-calls"
  | "length"
  | "content-filter"
  | "error"
  | "other";

export interface TextPart {
  type: "text";
  text: string;
  providerMetadata?: ProviderMetadata;
}

export interface ImagePart {
  type: "image";
  /** Raw bytes, base64 string, data URL, or remote http(s) URL */
  image: Uint8Array | string;
  mediaType: string;
}

export interface ReasoningPart {
  type: "reasoning";
  text?: string;
  summary?: string[];
  providerMetadata?: ProviderMetadata;
}

export interface ToolCallPart {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  /** Raw JSON arguments string */
  args: string;
  providerMetadata?: ProviderMetadata;
}

export type ToolResultOutput = string | Array<TextPart | ImagePart>;

export interface ToolResultPart {
  type: "tool-result";
  toolCallId: string;
  toolName: string;
  output: ToolResultOutput;
}

export type UserContentPart = TextPart | ImagePart;
export type AssistantContentPart = TextPart | ReasoningPart | ToolCallPart;

export interface UserMessage {
  role: "user";
  content: string | UserContentPart[];
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContentPart[];
  providerMetadata?: ProviderMetadata;
}

export interface ToolMessage {
  role: "tool";
  content: ToolResultPart[];
}

export type ModelMessage = UserMessage | AssistantMessage | ToolMessage;

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LanguageModelUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  totalTokens?: number;
}

export interface LanguageModelCallOptions {
  system?: string;
  messages: readonly ModelMessage[];
  tools?: readonly ToolDefinition[];
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  reasoningEffort?: ReasoningEffort;
  providerOptions?: ProviderMetadata;
  signal?: AbortSignal;
}

export interface LanguageModelResponseMetadata {
  id: string;
  modelId?: string;
  raw?: unknown;
}

export interface LanguageModelGenerateResult {
  content: AssistantContentPart[];
  text: string;
  toolCalls: ToolCallPart[];
  finishReason: FinishReason;
  usage?: LanguageModelUsage;
  response: LanguageModelResponseMetadata;
  providerMetadata?: ProviderMetadata;
}

export interface LanguageModel {
  readonly specificationVersion: "v1";
  readonly provider: string;
  readonly modelId: string;
  doGenerate(options: LanguageModelCallOptions): Promise<LanguageModelGenerateResult>;
}
