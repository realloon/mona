import type { ToolDefinition } from "../tools/types.ts";

export type ResponseInputContentPart =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url?: string; file_id?: string }
  | { type: "input_file"; file_id: string };

export interface ResponseInputMessage {
  type?: "message";
  role: "user" | "assistant" | "system" | "developer";
  content: string | ResponseInputContentPart[];
}

export interface ResponseFunctionCallItem {
  id?: string;
  type: "function_call";
  call_id: string;
  name: string;
  arguments: string;
  status?: string;
}

export type ToolOutput = string | ResponseInputContentPart[];

export interface ResponseFunctionCallOutputItem {
  type: "function_call_output";
  call_id: string;
  output: ToolOutput;
}

export type ResponseInputItem =
  | ResponseInputMessage
  | ResponseFunctionCallItem
  | ResponseFunctionCallOutputItem
  | ResponseOutputItem
  | Record<string, unknown>;

export interface CreateResponseRequest {
  model: string;
  input: string | ResponseInputItem[];
  instructions?: string;
  temperature?: number;
  top_p?: number;
  max_output_tokens?: number;
  stream?: boolean;
  reasoning?: {
    effort?: "none" | "low" | "medium" | "high" | "max";
  };
  tools?: readonly ToolDefinition[];
}

export interface OutputTextPart {
  type: "output_text";
  text: string;
  annotations?: unknown[];
}

export interface RefusalPart {
  type: "refusal";
  refusal: string;
}

export type ResponseOutputContentPart =
  | OutputTextPart
  | RefusalPart
  | { type: string; [key: string]: unknown };

export interface ResponseOutputMessage {
  id?: string;
  type: "message";
  role: "assistant";
  status?: string;
  content: ResponseOutputContentPart[];
}

export interface ResponseReasoningItem {
  id?: string;
  type: "reasoning";
  content?: Array<{ type: string; text?: string }>;
  summary?: Array<{ type: string; text?: string }>;
}

export type ResponseOutputItem =
  | ResponseOutputMessage
  | ResponseReasoningItem
  | ResponseFunctionCallItem
  | { type: string; [key: string]: unknown };

export interface ResponseUsage {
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

export interface ResponseError {
  code?: string | null;
  message: string;
}

export interface ResponseObject {
  id: string;
  object?: string;
  created_at?: number;
  status: string;
  model?: string;
  output?: ResponseOutputItem[];
  output_text?: string;
  usage?: ResponseUsage;
  error?: ResponseError | null;
}

export type TtsVoiceId = "stella" | "tide";
export type TtsFormat = "wav" | "pcm";

export interface CreateTtsRequest {
  text: string;
  voice_id?: TtsVoiceId;
  format?: TtsFormat;
  filter_markdown?: boolean;
}

export type FilePurpose = "user_data" | "text_recognition" | "rich_layout_recognition";

export interface UploadFileRequest {
  data: Uint8Array;
  filename: string;
  contentType: string;
  purpose: FilePurpose;
}

export interface UploadedFileObject {
  id: string;
  object?: string;
  bytes?: number;
  created_at?: number;
  filename?: string;
  purpose?: string;
}

export interface WebSearchRequest {
  query: string;
  count?: number;
  ori_question?: string;
  need_content?: boolean;
}

export interface WebSearchResultItem {
  url: string;
  title?: string;
  snippet?: string;
  summary?: string;
  content?: string;
  date?: string | null;
  rerank_score?: number;
}

export interface WebSearchResponse {
  results: WebSearchResultItem[];
}

export interface WebFetchRequest {
  url: string;
}

export interface WebFetchResponse {
  content: string;
  title?: string;
}
