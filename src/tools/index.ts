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
import {
  executeWebFetchTool,
  executeWebSearchTool,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  webFetchToolDefinition,
  webSearchToolDefinition,
  type WebToolContext,
} from "./web.ts";
import type { ToolCall, ToolDefinition, ToolOutput } from "./types.ts";

export type { FileToolContext } from "./file.ts";
export type { SendImageSource, SendImageToolContext } from "./image.ts";
export type { ScheduleToolContext } from "./schedule.ts";
export type { SpeakToolContext } from "./speak.ts";
export type { WebToolContext } from "./web.ts";
export type {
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
  web?: WebToolContext;
  uploadImage?: FileToolContext["uploadImage"];
  skills?: readonly Skill[];
}

export function createDefaultTools(): ToolDefinition[] {
  return [
    webSearchToolDefinition,
    webFetchToolDefinition,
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
    if (call.name === WEB_SEARCH_TOOL_NAME) {
      return await executeWebSearchTool(call, options?.web, options?.signal);
    }
    if (call.name === WEB_FETCH_TOOL_NAME) {
      return await executeWebFetchTool(call, options?.web, options?.signal);
    }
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
