import type { ToolOutput } from "../deepseek/types.ts";

export type { ToolOutput };

export interface FunctionToolDefinition {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type BuiltInToolDefinition =
  | { type: "deepseek_web_search" }
  | { type: "deepseek_read_url" };

export type ToolDefinition = FunctionToolDefinition | BuiltInToolDefinition;

export interface ToolCall {
  callId: string;
  name: string;
  arguments: string;
}
