import type { ToolOutput } from "../deepseek/types.ts";

export type { ToolOutput };

export interface FunctionToolDefinition {
  type: "function";
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type ToolDefinition = FunctionToolDefinition;

export interface ToolCall {
  callId: string;
  name: string;
  arguments: string;
}
