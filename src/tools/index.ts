import type { Skill } from "../agent/skills.ts";
import { executeFileTool, fileToolDefinitions, type FileToolContext } from "./file.ts";
import {
  executeSendImageTool,
  SEND_IMAGE_TOOL_NAME,
  sendImageToolDefinition,
  type SendImageToolContext,
} from "./image.ts";
import { executeRunTool, RUN_TOOL_NAME, runToolDefinition } from "./run.ts";
import {
  executeScheduleTool,
  SCHEDULE_TOOL_NAME,
  scheduleToolDefinition,
  type ScheduleToolContext,
} from "./schedule.ts";
import { executeSkillTool, SKILL_TOOL_NAME, skillToolDefinition } from "./skill.ts";
import {
  executeSpeakTool,
  SPEAK_TOOL_NAME,
  speakToolDefinition,
  type SpeakToolContext,
} from "./speak.ts";
import type { ToolCall, ToolDefinition, ToolOutput } from "./types.ts";

export type { FileToolContext } from "./file.ts";
export type { SendImageSource, SendImageToolContext } from "./image.ts";
export type { ScheduleToolContext } from "./schedule.ts";
export type { SpeakToolContext } from "./speak.ts";
export type {
  BuiltInToolDefinition,
  FunctionToolDefinition,
  ToolCall,
  ToolDefinition,
  ToolOutput,
} from "./types.ts";

export interface ExecuteToolOptions {
  signal?: AbortSignal;
  speak?: SpeakToolContext;
  sendImage?: SendImageToolContext;
  schedule?: ScheduleToolContext;
  uploadImage?: FileToolContext["uploadImage"];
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
    sendImageToolDefinition,
    scheduleToolDefinition,
  ];
}

export async function executeToolCall(
  call: ToolCall,
  workspace: string,
  options?: ExecuteToolOptions,
): Promise<ToolOutput> {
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
    if (call.name === SEND_IMAGE_TOOL_NAME) {
      return await executeSendImageTool(call, workspace, options?.sendImage);
    }
    if (call.name === SCHEDULE_TOOL_NAME) {
      return await executeScheduleTool(call, options?.schedule);
    }
    return await executeFileTool(call, workspace, { uploadImage: options?.uploadImage });
  } catch (err) {
    if (options?.signal?.aborted) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    return `error: ${message}`;
  }
}
