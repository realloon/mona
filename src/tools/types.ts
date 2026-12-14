import type { ToolDefinition } from "../ai/index.ts";
import type { StoredToolResultOutput } from "../session/types.ts";

export type { ToolDefinition };
export type ToolOutput = StoredToolResultOutput;

export interface ToolCall {
  callId: string;
  name: string;
  arguments: string;
}
