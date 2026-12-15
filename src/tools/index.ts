import type { Skill } from "../agent/skills.ts";
import { executeFileTool, fileToolDefinitions } from "./file.ts";
import { executeSendImageTool, SEND_IMAGE_TOOL_NAME, sendImageToolDefinition, type SendImageToolContext } from "./image.ts";
import { executeRunTool, RUN_TOOL_NAME, runToolDefinition } from "./run.ts";
import { executeScheduleTool, SCHEDULE_TOOL_NAME, scheduleToolDefinition, type ScheduleToolContext } from "./schedule.ts";
import { executeSkillTool, SKILL_TOOL_NAME, skillToolDefinition } from "./skill.ts";
import { executeSpeakTool, SPEAK_TOOL_NAME, speakToolDefinition, type SpeakToolContext } from "./speak.ts";
import type { ToolCall, ToolDefinition, ToolOutput } from "./args.ts";
import { executeWebFetchTool, executeWebSearchTool, WEB_FETCH_TOOL_NAME, WEB_SEARCH_TOOL_NAME, webFetchToolDefinition, webSearchToolDefinition, type WebToolContext } from "./web.ts";

export type { ScheduleToolContext, SendImageToolContext, SpeakToolContext, ToolCall, ToolDefinition, ToolOutput, WebToolContext };
export type { SendImageSource } from "./image.ts";

export interface ExecuteToolOptions {
  signal?: AbortSignal;
  speak?: SpeakToolContext;
  sendImage?: SendImageToolContext;
  schedule?: ScheduleToolContext;
  web?: WebToolContext;
  skills?: readonly Skill[];
}

export const createDefaultTools = (): ToolDefinition[] => [
  webSearchToolDefinition, webFetchToolDefinition, runToolDefinition, skillToolDefinition,
  ...fileToolDefinitions, speakToolDefinition, sendImageToolDefinition, scheduleToolDefinition,
];

export async function executeToolCall(call: ToolCall, workspace: string, options?: ExecuteToolOptions): Promise<ToolOutput> {
  try {
    switch (call.name) {
      case WEB_SEARCH_TOOL_NAME: return await executeWebSearchTool(call, options?.web, options?.signal);
      case WEB_FETCH_TOOL_NAME: return await executeWebFetchTool(call, options?.web, options?.signal);
      case RUN_TOOL_NAME: return await executeRunTool(call, workspace, { signal: options?.signal });
      case SKILL_TOOL_NAME: return executeSkillTool(call, options?.skills ?? []);
      case SPEAK_TOOL_NAME: return await executeSpeakTool(call, options?.speak, options?.signal);
      case SEND_IMAGE_TOOL_NAME: return await executeSendImageTool(call, workspace, options?.sendImage);
      case SCHEDULE_TOOL_NAME: return await executeScheduleTool(call, options?.schedule);
      default: return await executeFileTool(call, workspace);
    }
  } catch (err) {
    if (options?.signal?.aborted) throw err;
    return `error: ${err instanceof Error ? err.message : String(err)}`;
  }
}
