import type { AssistantMessage, LanguageModelUsage, TextPart } from "../ai/index.ts";

export interface StoredImagePart {
  type: "image";
  path: string;
  mediaType: string;
}

export type StoredUserContentPart = TextPart | StoredImagePart;

export type StoredToolResultOutput = string | Array<TextPart | StoredImagePart>;

export interface StoredToolResultPart {
  type: "tool-result";
  toolCallId: string;
  toolName: string;
  output: StoredToolResultOutput;
}

export interface StoredUserMessage {
  role: "user";
  content: string | StoredUserContentPart[];
}

export interface StoredToolMessage {
  role: "tool";
  content: StoredToolResultPart[];
}

export type StoredMessage = StoredUserMessage | AssistantMessage | StoredToolMessage;

export interface SessionHeaderRecord {
  type: "session";
  version: 2;
  id: string;
  chatKey: string;
  createdAt: string;
}

export interface SessionItemRecord {
  type: "item";
  ts: string;
  source: "user" | "assistant" | "tool";
  message: StoredMessage;
  qqMsgId?: string;
  responseId?: string;
}

export interface SessionUsageRecord {
  type: "usage";
  ts: string;
  responseId: string;
  provider?: string;
  model?: string;
  usage?: LanguageModelUsage;
}

export type SessionRecord = SessionHeaderRecord | SessionItemRecord | SessionUsageRecord;

export interface SessionIndex {
  version: 2;
  active: Record<string, string>;
  models: Record<string, string>;
}
