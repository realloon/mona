import type { Skill } from "../agent/skills.ts";
import { executeFileTool, fileToolDefinitions } from "./file.ts";
import { executeRunTool, RUN_TOOL_NAME, runToolDefinition } from "./run.ts";
import { executeSkillTool, SKILL_TOOL_NAME, skillToolDefinition } from "./skill.ts";
import {
  executeSpeakTool,
  SPEAK_TOOL_NAME,
  speakToolDefinition,
  type SpeakToolContext,
} from "./speak.ts";
import type { ToolCall, ToolDefinition } from "./types.ts";

export type { SpeakToolContext } from "./speak.ts";
export type {
  BuiltInToolDefinition,
  FunctionToolDefinition,
  ToolCall,
  ToolDefinition,
} from "./types.ts";

export interface ExecuteToolOptions {
  signal?: AbortSignal;
  speak?: SpeakToolContext;
  skills?: readonly Skill[];
}

export function createDefaultTools(): ToolDefinition[] {
  return [
    { type: "deepseek_web_search" },
    { type: "deepseek_read_url" },
    runToolDefinition,
    skillToolDefinition,
    ...fileToolDefinitions,
    speakToolDefinition,
  ];
}

export async function executeToolCall(
  call: ToolCall,
  workspace: string,
  options?: ExecuteToolOptions,
): Promise<string> {
  try {
    if (call.name === RUN_TOOL_NAME) {
      return await executeRunTool(call, workspace, { signal: options?.signal });
    }
    if (call.name === SKILL_TOOL_NAME) {
      return executeSkillTool(call, options?.skills ?? []);
    }
    if (call.name === SPEAK_TOOL_NAME) {
      return await executeSpeakTool(call, options?.speak, options?.signal);
    }
    return await executeFileTool(call, workspace);
  } catch (err) {
    if (options?.signal?.aborted) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    return `error: ${message}`;
  }
}
