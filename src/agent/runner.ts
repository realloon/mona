import {
  extractFunctionCalls,
  extractOutputText,
  type DeepSeekClient,
} from "../deepseek/client.ts";
import type {
  ResponseFunctionCallOutputItem,
  ResponseInputContentPart,
  ResponseInputItem,
  ResponseInputMessage,
  ResponseObject,
  ToolOutput,
} from "../deepseek/types.ts";
import type { QQGatewayLogger } from "../qq/gateway.ts";
import type { SessionStore } from "../session/store.ts";
import type { SessionRecord } from "../session/types.ts";
import {
  executeToolCall,
  type ScheduleToolContext,
  type SendImageToolContext,
  type SpeakToolContext,
  type ToolCall,
  type ToolDefinition,
} from "../tools/index.ts";
import { buildInstructions } from "./prompt.ts";
import { listSkills } from "./skills.ts";
import { buildTimeContextText } from "./time.ts";

export interface RunAgentTurnOptions {
  deepseek: DeepSeekClient;
  sessionStore: SessionStore;
  sessionId: string;
  userText?: string;
  userContent?: ResponseInputContentPart[];
  qqMsgId?: string;
  workspace: string;
  instructions?: string;
  tools?: readonly ToolDefinition[];
  speak?: SpeakToolContext;
  sendImage?: SendImageToolContext;
  schedule?: ScheduleToolContext;
  onText?: (text: string) => void | Promise<void>;
  executeTool?: (call: ToolCall, workspace: string) => Promise<ToolOutput>;
  maxRounds?: number;
  now?: () => Date;
  timeZone?: string;
  logger: QQGatewayLogger;
}

export interface AgentTurnResult {
  text: string;
  rounds: number;
  lastResponse: ResponseObject;
  hitMaxRounds: boolean;
}

const DEFAULT_MAX_ROUNDS = 32;

export async function runAgentTurn(options: RunAgentTurnOptions): Promise<AgentTurnResult> {
  const {
    deepseek,
    sessionStore,
    sessionId,
    userText,
    userContent,
    qqMsgId,
    workspace,
    instructions,
    tools,
    speak,
    sendImage,
    schedule,
    onText,
    executeTool,
    maxRounds = DEFAULT_MAX_ROUNDS,
    now = () => new Date(),
    timeZone,
    logger,
  } = options;

  const contentParts: ResponseInputContentPart[] =
    userContent && userContent.length > 0
      ? userContent
      : userText
        ? [{ type: "input_text", text: userText }]
        : [];
  if (contentParts.length === 0) {
    throw new Error("runAgentTurn requires non-empty userText or userContent");
  }

  const skills = await listSkills(workspace);
  const uploadImage = async (params: {
    data: Uint8Array;
    filename: string;
    contentType: string;
  }) => {
    const uploaded = await deepseek.uploadFile({
      ...params,
      purpose: "user_data",
    });
    logger.info(
      `[agent] Uploaded local image ${params.filename} -> ${uploaded.id} (${params.data.byteLength} bytes)`,
    );
    return uploaded.id;
  };
  const originalQuestion = contentParts
    .filter((part): part is { type: "input_text"; text: string } => part.type === "input_text")
    .map((part) => part.text)
    .join(" ")
    .trim();
  const web = {
    searchWeb: (params: Parameters<DeepSeekClient["searchWeb"]>[0], signal?: AbortSignal) =>
      deepseek.searchWeb(params, { signal }),
    fetchWeb: (params: Parameters<DeepSeekClient["fetchWeb"]>[0], signal?: AbortSignal) =>
      deepseek.fetchWeb(params, { signal }),
    ...(originalQuestion ? { originalQuestion } : {}),
  };
  const runTool =
    executeTool ??
    ((call, dir) =>
      executeToolCall(call, dir, { speak, sendImage, schedule, web, uploadImage, skills }));
  const resolvedInstructions =
    instructions ?? (await buildInstructions(workspace, { skills }));
  const { items: history, lastMessageAt } = await sessionStore.loadSessionHistory(sessionId);
  const turnTime = now();
  const userTs = turnTime.toISOString();

  const userItem: ResponseInputMessage = {
    type: "message",
    role: "user",
    content: contentParts,
  };
  const timeItem: ResponseInputMessage = {
    type: "message",
    role: "user",
    content: [{ type: "input_text", text: buildTimeContextText(turnTime, lastMessageAt, timeZone) }],
  };
  const input: ResponseInputItem[] = [...history, userItem, timeItem];

  let userPersisted = false;

  for (let round = 1; round <= maxRounds; round++) {
    const startedAt = Date.now();
    const response = await deepseek.createResponse({
      input,
      instructions: resolvedInstructions,
      ...(tools !== undefined ? { tools } : {}),
    });

    const elapsedMs = Date.now() - startedAt;
    const usage = response.usage;
    const cached = usage?.input_tokens_details?.cached_tokens ?? 0;
    const text = extractOutputText(response);
    const calls = extractFunctionCalls(response);

    logger.info(
      `[agent] Round ${round} completed in ${elapsedMs}ms (session=${sessionId}, id=${response.id}, in=${usage?.input_tokens ?? "?"}, cached=${cached}, out=${usage?.output_tokens ?? "?"}, calls=${calls.length})`,
    );

    const assistantTs = now().toISOString();
    const assistantItems: ResponseInputItem[] =
      Array.isArray(response.output) && response.output.length > 0
        ? response.output
        : text
          ? [
              {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text }],
              },
            ]
          : [];

    const records: SessionRecord[] = [];
    if (!userPersisted) {
      records.push(
        {
          type: "item",
          ts: userTs,
          source: "user",
          qqMsgId,
          item: userItem,
        },
        {
          type: "item",
          ts: userTs,
          source: "time",
          item: timeItem,
        },
      );
      userPersisted = true;
    }

    for (const item of assistantItems) {
      records.push({
        type: "item",
        ts: assistantTs,
        source: "assistant",
        responseId: response.id,
        item,
      });
    }

    records.push({
      type: "usage",
      ts: assistantTs,
      responseId: response.id,
      model: response.model,
      usage: response.usage,
    });

    if (calls.length === 0) {
      await sessionStore.appendRecords(sessionId, records);
      return {
        text,
        rounds: round,
        lastResponse: response,
        hitMaxRounds: false,
      };
    }

    if (text && onText) {
      await onText(text);
    }

    for (const call of calls) {
      logger.info(`[agent] Tool call: ${call.name} ${call.arguments}`);
    }

    const outputs = await Promise.all(calls.map((call) => runTool(call, workspace)));
    const toolTs = new Date().toISOString();
    const toolOutputItems: ResponseFunctionCallOutputItem[] = calls.map((call, index) => ({
      type: "function_call_output",
      call_id: call.callId,
      output: outputs[index] ?? "",
    }));

    for (const outputItem of toolOutputItems) {
      records.push({
        type: "item",
        ts: toolTs,
        source: "tool",
        responseId: response.id,
        item: outputItem,
      });
    }

    await sessionStore.appendRecords(sessionId, records);

    input.push(...assistantItems, ...toolOutputItems);

    if (round === maxRounds) {
      return {
        text,
        rounds: round,
        lastResponse: response,
        hitMaxRounds: true,
      };
    }
  }

  throw new Error("Agent loop exited unexpectedly");
}
