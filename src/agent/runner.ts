import {
  generateText,
  type AssistantMessage,
  type GenerateTextResult,
  type LanguageModel,
  type ModelMessage,
} from "../ai/index.ts";
import type { QQGatewayLogger } from "../qq/gateway.ts";
import { hydrateStoredMessage, type SessionStore } from "../session/store.ts";
import type { SessionRecord, StoredToolMessage, StoredUserContentPart, StoredUserMessage } from "../session/types.ts";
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

export async function runAgentTurn(opts: RunAgentTurnOptions): Promise<AgentTurnResult> {
  const { model, sessionStore, sessionId, workspace, logger, maxRounds = 32, now = () => new Date() } = opts;
  const contentParts: StoredUserContentPart[] =
    opts.userContent?.length ? opts.userContent : opts.userText ? [{ type: "text", text: opts.userText }] : [];
  if (contentParts.length === 0) throw new Error("runAgentTurn requires non-empty userText or userContent");

  const skills = await listSkills(workspace);
  const originalQuestion = contentParts.filter((p) => p.type === "text").map((p) => p.text).join(" ").trim();
  const web: WebToolContext | undefined = opts.web
    ? { ...opts.web, ...(originalQuestion && !opts.web.originalQuestion ? { originalQuestion } : {}) }
    : undefined;
  const runTool =
    opts.executeTool ??
    ((call, dir) => executeToolCall(call, dir, { speak: opts.speak, sendImage: opts.sendImage, schedule: opts.schedule, web, skills }));
  const tools = opts.tools ?? createDefaultTools();
  const system = opts.instructions ?? (await buildInstructions(workspace, { skills }));

  const { messages: history, lastMessageAt } = await sessionStore.loadSessionHistory(sessionId);
  const turnTime = now();
  const userTs = turnTime.toISOString();
  const storedUser: StoredUserMessage = {
    role: "user",
    content: [...contentParts, { type: "text", text: buildTimeContextText(turnTime, lastMessageAt, opts.timeZone) }],
  };
  const messages: ModelMessage[] = [...history, await hydrateStoredMessage(storedUser)];
  let userPersisted = false;

  for (let round = 1; round <= maxRounds; round++) {
    const startedAt = Date.now();
    const response = await generateText({ model, system, messages, tools });
    const usage = response.usage;
    const calls: ToolCall[] = response.toolCalls.map((tc) => ({ callId: tc.toolCallId, name: tc.toolName, arguments: tc.args }));
    logger.info(
      `[agent] Round ${round} completed in ${Date.now() - startedAt}ms (provider=${model.provider}, model=${model.modelId}, session=${sessionId}, id=${response.response.id}, in=${usage?.inputTokens ?? "?"}, cached=${usage?.cachedInputTokens ?? 0}, out=${usage?.outputTokens ?? "?"}, calls=${calls.length})`,
    );

    const assistantTs = now().toISOString();
    const assistantMsg: AssistantMessage | null =
      response.content.length > 0
        ? { role: "assistant", content: response.content }
        : response.text
          ? { role: "assistant", content: [{ type: "text", text: response.text }] }
          : null;

    const records: SessionRecord[] = [];
    if (!userPersisted) {
      records.push({ type: "item", ts: userTs, source: "user", qqMsgId: opts.qqMsgId, message: storedUser });
      userPersisted = true;
    }
    if (assistantMsg) {
      records.push({ type: "item", ts: assistantTs, source: "assistant", responseId: response.response.id, message: assistantMsg });
    }
    records.push({ type: "usage", ts: assistantTs, responseId: response.response.id, provider: model.provider, model: response.response.modelId ?? model.modelId, usage });

    if (calls.length === 0) {
      await sessionStore.appendRecords(sessionId, records);
      return { text: response.text, rounds: round, lastResponse: response, hitMaxRounds: false };
    }

    if (response.text && opts.onText) await opts.onText(response.text);
    for (const call of calls) logger.info(`[agent] Tool call: ${call.name} ${call.arguments}`);

    const outputs = await Promise.all(calls.map((c) => runTool(c, workspace)));
    const storedTool: StoredToolMessage = {
      role: "tool",
      content: calls.map((c, i) => ({ type: "tool-result", toolCallId: c.callId, toolName: c.name, output: outputs[i] ?? "" })),
    };
    records.push({ type: "item", ts: new Date().toISOString(), source: "tool", responseId: response.response.id, message: storedTool });
    await sessionStore.appendRecords(sessionId, records);

    if (assistantMsg) messages.push(assistantMsg);
    messages.push(await hydrateStoredMessage(storedTool));

    if (round === maxRounds) {
      return { text: response.text, rounds: round, lastResponse: response, hitMaxRounds: true };
    }
  }
  throw new Error("Agent loop exited unexpectedly");
}
