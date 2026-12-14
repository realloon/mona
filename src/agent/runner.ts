import {
  generateText,
  type AssistantMessage,
  type GenerateTextResult,
  type LanguageModel,
  type ModelMessage,
} from "../ai/index.ts";
import { hydrateStoredMessage } from "../media/store.ts";
import type { QQGatewayLogger } from "../qq/gateway.ts";
import type { SessionStore } from "../session/store.ts";
import type {
  SessionRecord,
  StoredToolMessage,
  StoredUserContentPart,
  StoredUserMessage,
} from "../session/types.ts";
import {
  createDefaultTools,
  executeToolCall,
  type ScheduleToolContext,
  type SendImageToolContext,
  type SpeakToolContext,
  type ToolCall,
  type ToolDefinition,
  type ToolOutput,
  type WebToolContext,
} from "../tools/index.ts";
import { buildInstructions } from "./prompt.ts";
import { listSkills } from "./skills.ts";
import { buildTimeContextText } from "./time.ts";

export interface RunAgentTurnOptions {
  model: LanguageModel;
  sessionStore: SessionStore;
  sessionId: string;
  userText?: string;
  userContent?: StoredUserContentPart[];
  qqMsgId?: string;
  workspace: string;
  instructions?: string;
  tools?: readonly ToolDefinition[];
  speak?: SpeakToolContext;
  sendImage?: SendImageToolContext;
  schedule?: ScheduleToolContext;
  web?: WebToolContext;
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
  lastResponse: GenerateTextResult;
  hitMaxRounds: boolean;
}

const DEFAULT_MAX_ROUNDS = 32;

export async function runAgentTurn(options: RunAgentTurnOptions): Promise<AgentTurnResult> {
  const {
    model,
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
    web,
    onText,
    executeTool,
    maxRounds = DEFAULT_MAX_ROUNDS,
    now = () => new Date(),
    timeZone,
    logger,
  } = options;

  const contentParts: StoredUserContentPart[] =
    userContent && userContent.length > 0
      ? userContent
      : userText
        ? [{ type: "text", text: userText }]
        : [];
  if (contentParts.length === 0) {
    throw new Error("runAgentTurn requires non-empty userText or userContent");
  }

  const skills = await listSkills(workspace);
  const originalQuestion = contentParts
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join(" ")
    .trim();
  const resolvedWeb: WebToolContext | undefined = web
    ? {
        ...web,
        ...(originalQuestion && !web.originalQuestion ? { originalQuestion } : {}),
      }
    : undefined;
  const runTool =
    executeTool ??
    ((call, dir) =>
      executeToolCall(call, dir, {
        speak,
        sendImage,
        schedule,
        web: resolvedWeb,
        skills,
      }));
  const resolvedTools = tools ?? createDefaultTools();
  const resolvedInstructions =
    instructions ?? (await buildInstructions(workspace, { skills }));
  const { messages: history, lastMessageAt } = await sessionStore.loadSessionHistory(sessionId);
  const turnTime = now();
  const userTs = turnTime.toISOString();

  const storedUserMessage: StoredUserMessage = {
    role: "user",
    content: [
      ...contentParts,
      { type: "text", text: buildTimeContextText(turnTime, lastMessageAt, timeZone) },
    ],
  };

  const messages: ModelMessage[] = [...history, await hydrateStoredMessage(storedUserMessage)];

  let userPersisted = false;

  for (let round = 1; round <= maxRounds; round++) {
    const startedAt = Date.now();
    const response = await generateText({
      model,
      system: resolvedInstructions,
      messages,
      tools: resolvedTools,
    });

    const elapsedMs = Date.now() - startedAt;
    const usage = response.usage;
    const cached = usage?.cachedInputTokens ?? 0;
    const text = response.text;
    const calls: ToolCall[] = response.toolCalls.map((tc) => ({
      callId: tc.toolCallId,
      name: tc.toolName,
      arguments: tc.args,
    }));

    logger.info(
      `[agent] Round ${round} completed in ${elapsedMs}ms (provider=${model.provider}, model=${model.modelId}, session=${sessionId}, id=${response.response.id}, in=${usage?.inputTokens ?? "?"}, cached=${cached}, out=${usage?.outputTokens ?? "?"}, calls=${calls.length})`,
    );

    const assistantTs = now().toISOString();
    const assistantMessage: AssistantMessage | null =
      response.content.length > 0
        ? { role: "assistant", content: response.content }
        : text
          ? { role: "assistant", content: [{ type: "text", text }] }
          : null;

    const records: SessionRecord[] = [];
    if (!userPersisted) {
      records.push({
        type: "item",
        ts: userTs,
        source: "user",
        qqMsgId,
        message: storedUserMessage,
      });
      userPersisted = true;
    }

    if (assistantMessage) {
      records.push({
        type: "item",
        ts: assistantTs,
        source: "assistant",
        responseId: response.response.id,
        message: assistantMessage,
      });
    }

    records.push({
      type: "usage",
      ts: assistantTs,
      responseId: response.response.id,
      provider: model.provider,
      model: response.response.modelId ?? model.modelId,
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
    const storedToolMessage: StoredToolMessage = {
      role: "tool",
      content: calls.map((call, index) => ({
        type: "tool-result",
        toolCallId: call.callId,
        toolName: call.name,
        output: outputs[index] ?? "",
      })),
    };

    records.push({
      type: "item",
      ts: toolTs,
      source: "tool",
      responseId: response.response.id,
      message: storedToolMessage,
    });

    await sessionStore.appendRecords(sessionId, records);

    if (assistantMessage) {
      messages.push(assistantMessage);
    }
    messages.push(await hydrateStoredMessage(storedToolMessage));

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
