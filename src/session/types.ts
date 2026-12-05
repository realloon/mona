import type { ResponseInputItem, ResponseUsage } from "../deepseek/types.ts";

export interface SessionHeaderRecord {
  type: "session";
  version: 1;
  id: string;
  chatKey: string;
  createdAt: string;
}

export interface SessionItemRecord {
  type: "item";
  ts: string;
  source: "user" | "assistant" | "tool" | "time";
  item: ResponseInputItem;
  qqMsgId?: string;
  responseId?: string;
}

export interface SessionUsageRecord {
  type: "usage";
  ts: string;
  responseId: string;
  model?: string;
  usage?: ResponseUsage;
}

export type SessionRecord =
  | SessionHeaderRecord
  | SessionItemRecord
  | SessionUsageRecord;

export interface SessionIndex {
  version: 1;
  active: Record<string, string>;
}
