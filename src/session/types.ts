import type { AssistantMessage, TextPart, Usage } from "@realloon/ai";
import type { ContextHashes } from "../agent/prompt.ts";

export interface StoredImagePart { type: "image"; path: string; mediaType: string; }
export type StoredUserContentPart = TextPart | StoredImagePart;
export type StoredToolResultOutput = string | Array<TextPart | StoredImagePart>;
export interface StoredToolResultPart { type: "tool-result"; callId: string; name: string; output: StoredToolResultOutput; }

export interface StoredUserMessage { role: "user"; content: string | StoredUserContentPart[]; }
export interface StoredToolMessage { role: "tool"; content: StoredToolResultPart[]; }
export type StoredMessage = StoredUserMessage | AssistantMessage | StoredToolMessage;

export interface SessionHeaderRecord { type: "session"; version: 2; id: string; chatKey: string; createdAt: string; }
export interface SessionItemRecord {
  type: "item";
  ts: string;
  source: "user" | "assistant" | "tool";
  message: StoredMessage;
  qqMsgId?: string;
  responseId?: string;
  contextHashes?: ContextHashes;
}
export interface SessionUsageRecord {
  type: "usage";
  ts: string;
  responseId: string;
  provider?: string;
  model?: string;
  usage?: Usage;
}

export type SessionRecord = SessionHeaderRecord | SessionItemRecord | SessionUsageRecord;
export interface SessionIndex { version: 2; active: Record<string, string>; models: Record<string, string>; }
