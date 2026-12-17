import { generate, type GenerateResult, type Message, type Model } from "@realloon/ai";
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
import { buildContextUpdates, DEFAULT_INSTRUCTIONS } from "./prompt.ts";
import { listSkills } from "./skills.ts";
import { buildTimeContextText } from "./time.ts";

export interface RunAgentTurnOptions {
  model: Model;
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
  lastResponse: GenerateResult;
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
  const system = opts.instructions ?? DEFAULT_INSTRUCTIONS;

  const { messages: history, lastMessageAt, contextHashes } = await sessionStore.loadSessionHistory(sessionId);
  const { blocks: contextBlocks, hashes: nextContextHashes } =
    opts.instructions === undefined
      ? await buildContextUpdates(workspace, contextHashes, { skills })
      : { blocks: [], hashes: contextHashes };

  const turnTime = now();
  const userTs = turnTime.toISOString();
  const storedUser: StoredUserMessage = {
    role: "user",
    content: [
      ...contextBlocks.map((text) => ({ type: "text" as const, text })),
      ...contentParts,
      { type: "text", text: buildTimeContextText(turnTime, lastMessageAt, opts.timeZone) },
    ],
  };
  const messages: Message[] = [...history, await hydrateStoredMessage(storedUser)];
  let userPersisted = false;

  for (let round = 1; round <= maxRounds; round++) {
    const startedAt = Date.now();
    const response = await generate({ model, system, messages, tools });
    const usage = response.usage;
    const calls: ToolCall[] = response.toolCalls.map((tc) => ({ callId: tc.id, name: tc.name, arguments: tc.arguments }));
    logger.info(
      `[agent] #${round} ${model.modelId} ${Date.now() - startedAt}ms (in=${usage?.inputTokens ?? "?"}, cached=${usage?.cachedReadTokens ?? 0}, out=${usage?.outputTokens ?? "?"}${calls.length ? `, calls=${calls.length}` : ""})`,
    );

    const assistantTs = now().toISOString();
    const assistantMsg = response.message.content.length > 0 ? response.message : null;
    const records: SessionRecord[] = [];
    if (!userPersisted) {
      records.push({
        type: "item",
        ts: userTs,
        source: "user",
        qqMsgId: opts.qqMsgId,
        message: storedUser,
        ...(contextBlocks.length > 0 ? { contextHashes: nextContextHashes } : {}),
      });
      userPersisted = true;
    }
    if (assistantMsg) {
      records.push({ type: "item", ts: assistantTs, source: "assistant", responseId: response.response.id, message: assistantMsg });
    }
    records.push({ type: "usage", ts: assistantTs, responseId: response.response.id, provider: model.provider, model: response.response.model, usage });

    if (calls.length === 0) {
      await sessionStore.appendRecords(sessionId, records);
      return { text: response.text, rounds: round, lastResponse: response, hitMaxRounds: false };
    }

    if (response.text && opts.onText) await opts.onText(response.text);
    for (const call of calls) logger.info(`[agent] tool: ${call.name} ${call.arguments}`);

    const outputs = await Promise.all(calls.map((c) => runTool(c, workspace)));
    const storedTool: StoredToolMessage = {
      role: "tool",
      content: calls.map((c, i) => ({ type: "tool-result", callId: c.callId, name: c.name, output: outputs[i] ?? "" })),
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
