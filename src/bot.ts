import { runAgentTurn } from "./agent/runner.ts";
import type { DeepSeekClient } from "./deepseek/client.ts";
import type { QQApiClient } from "./qq/client.ts";
import type { QQGateway, QQGatewayLogger } from "./qq/gateway.ts";
import type { C2CMessageCreateEvent } from "./qq/types.ts";
import type { SessionStore } from "./session/store.ts";
import type { SpeakToolContext, ToolCall, ToolDefinition } from "./tools/index.ts";

export interface RegisterC2CChatOptions {
  gateway: QQGateway;
  apiClient: QQApiClient;
  deepseek: DeepSeekClient;
  sessionStore: SessionStore;
  workspace?: string;
  tools?: readonly ToolDefinition[];
  executeTool?: (call: ToolCall, workspace: string) => Promise<string>;
  maxRounds?: number;
  logger: QQGatewayLogger;
  maxSeenIds?: number;
}

const EMPTY_INPUT_REPLY = "目前仅支持文字消息，发一段文字跟我聊聊吧。";
const EMPTY_MODEL_REPLY = "（模型未返回有效文本内容）";
const MAX_ROUNDS_REPLY = "已达到单轮工具调用上限，请继续告诉我下一步。";
const ERROR_FALLBACK_REPLY = "抱歉，请求模型时出了点问题，请稍后再试。";
const NEW_SESSION_COMMAND = "/new";
const MAX_PASSIVE_REPLIES = 5;

export function registerC2CChatHandler(options: RegisterC2CChatOptions): () => void {
  const {
    gateway,
    apiClient,
    deepseek,
    sessionStore,
    workspace = sessionStore.monaHome,
    tools,
    executeTool,
    maxRounds,
    logger,
    maxSeenIds = 1000,
  } = options;
  const seenMsgIds = new Set<string>();

  return gateway.on("C2C_MESSAGE_CREATE", async (event: C2CMessageCreateEvent) => {
    if (seenMsgIds.has(event.id)) {
      logger.debug(`[bot] Skipping duplicate C2C message id=${event.id}`);
      return;
    }

    seenMsgIds.add(event.id);
    if (seenMsgIds.size > maxSeenIds) {
      const oldest = seenMsgIds.values().next().value;
      if (oldest !== undefined) {
        seenMsgIds.delete(oldest);
      }
    }

    const openid = event.author.user_openid ?? event.author.id;
    if (!openid) {
      logger.warn("[bot] Received C2C_MESSAGE_CREATE without author openid", event);
      return;
    }

    const userText = event.content.trim();
    const chatKey = `c2c:${openid}`;
    logger.info(
      `[bot] C2C message from ${openid} (msgId=${event.id}): ${JSON.stringify(userText)}`,
    );

    if (!userText) {
      await apiClient.sendC2CMessage(openid, {
        content: EMPTY_INPUT_REPLY,
        msg_id: event.id,
      });
      return;
    }

    if (userText.toLowerCase() === NEW_SESSION_COMMAND) {
      const newSessionId = await sessionStore.resetSession(chatKey);
      logger.info(`[bot] Reset session for ${chatKey} -> ${newSessionId}`);
      await apiClient.sendC2CMessage(openid, {
        content: `上下文已重置，新会话：${newSessionId}`,
        msg_id: event.id,
      });
      return;
    }

    const sessionId = await sessionStore.getOrCreateActiveSession(chatKey);
    let nextSeq = 1;
    let directMessagesSent = 0;
    const deferredTexts: string[] = [];

    const sendMarkdown = async (content: string, kind: "interim" | "final") => {
      const seq = nextSeq++;
      const sent = await apiClient.sendC2CMessage(openid, {
        content,
        msg_id: event.id,
        msg_seq: seq,
      });
      directMessagesSent += 1;
      logger.info(
        `[bot] Sent ${kind} reply to ${openid} (replyId=${sent.id}, seq=${seq}, chars=${content.length})`,
      );
    };

    const speak: SpeakToolContext = {
      synthesizeSpeech: (text, voice, signal) =>
        deepseek.synthesizeSpeech(
          { text, voice_id: voice, format: "pcm", filter_markdown: true },
          { signal },
        ),
      sendVoice: async (silkData, durationMs) => {
        const uploaded = await apiClient.uploadC2CMedia(openid, {
          file_type: 3,
          file_name: "voice.silk",
          file_data: Buffer.from(silkData).toString("base64"),
          srv_send_msg: false,
        });
        const seq = nextSeq++;
        const sent = await apiClient.sendC2CMediaMessage(openid, {
          file_info: uploaded.file_info,
          msg_id: event.id,
          msg_seq: seq,
        });
        directMessagesSent += 1;
        logger.info(
          `[bot] Sent voice to ${openid} (replyId=${sent.id}, seq=${seq}, duration=${(durationMs / 1000).toFixed(1)}s, bytes=${silkData.byteLength})`,
        );
      },
    };

    let replyContent: string | null = null;

    try {
      const result = await runAgentTurn({
        deepseek,
        sessionStore,
        sessionId,
        userText,
        qqMsgId: event.id,
        workspace,
        tools,
        speak,
        onText: async (text) => {
          if (nextSeq < MAX_PASSIVE_REPLIES) {
            await sendMarkdown(text, "interim");
          } else {
            deferredTexts.push(text);
          }
        },
        executeTool,
        maxRounds,
        logger,
      });

      const pendingParts = [...deferredTexts];
      if (result.text) {
        pendingParts.push(result.text);
      }

      if (pendingParts.length > 0) {
        replyContent = pendingParts.join("\n\n");
      } else if (result.hitMaxRounds) {
        replyContent = MAX_ROUNDS_REPLY;
      } else if (directMessagesSent === 0) {
        replyContent = EMPTY_MODEL_REPLY;
      }
    } catch (err) {
      logger.error(`[bot] Agent turn failed for msgId=${event.id}`, err);
      replyContent =
        deferredTexts.length > 0
          ? [...deferredTexts, ERROR_FALLBACK_REPLY].join("\n\n")
          : ERROR_FALLBACK_REPLY;
    }

    if (replyContent === null) {
      return;
    }

    await sendMarkdown(replyContent, "final");
  });
}
