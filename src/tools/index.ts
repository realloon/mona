import { executeFileTool, fileToolDefinitions } from "./file.ts";
import { executeRunTool, RUN_TOOL_NAME, runToolDefinition } from "./run.ts";
import type { ToolCall, ToolDefinition } from "./types.ts";

export type {
  BuiltInToolDefinition,
  FunctionToolDefinition,
  ToolCall,
  ToolDefinition,
} from "./types.ts";

export function createDefaultTools(): ToolDefinition[] {
  return [
    { type: "deepseek_web_search" },
    { type: "deepseek_read_url" },
    runToolDefinition,
    ...fileToolDefinitions,
  ];
}

export async function executeToolCall(
  call: ToolCall,
  workspace: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    if (call.name === RUN_TOOL_NAME) {
      return await executeRunTool(call, workspace, { signal });
    }
    return await executeFileTool(call, workspace);
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    return `error: ${message}`;
  }
}
