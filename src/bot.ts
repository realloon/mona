import type { DeepSeekClient } from "./deepseek/client.ts";
import type { ResponseInputItem, ResponseInputMessage } from "./deepseek/types.ts";
import type { QQApiClient } from "./qq/client.ts";
import type { QQGateway, QQGatewayLogger } from "./qq/gateway.ts";
import type { C2CMessageCreateEvent } from "./qq/types.ts";
import type { SessionStore } from "./session/store.ts";
import type { SessionRecord } from "./session/types.ts";

export interface RegisterC2CChatOptions {
  gateway: QQGateway;
  apiClient: QQApiClient;
  deepseek: DeepSeekClient;
  sessionStore: SessionStore;
  logger: QQGatewayLogger;
  maxSeenIds?: number;
}

const EMPTY_INPUT_REPLY = "目前仅支持文字消息，发一段文字跟我聊聊吧。";
const EMPTY_MODEL_REPLY = "（模型未返回有效文本内容）";
const ERROR_FALLBACK_REPLY = "抱歉，请求模型时出了点问题，请稍后再试。";
const NEW_SESSION_COMMAND = "/new";

export function registerC2CChatHandler(options: RegisterC2CChatOptions): () => void {
  const { gateway, apiClient, deepseek, sessionStore, logger, maxSeenIds = 1000 } = options;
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
        msg_type: 0,
        msg_id: event.id,
        msg_seq: 1,
      });
      return;
    }

    if (userText.toLowerCase() === NEW_SESSION_COMMAND) {
      const newSessionId = await sessionStore.resetSession(chatKey);
      logger.info(`[bot] Reset session for ${chatKey} -> ${newSessionId}`);
      await apiClient.sendC2CMessage(openid, {
        content: `上下文已重置，新会话：${newSessionId}`,
        msg_type: 0,
        msg_id: event.id,
        msg_seq: 1,
      });
      return;
    }

    const sessionId = await sessionStore.getOrCreateActiveSession(chatKey);
    const history = await sessionStore.loadInputItems(sessionId);

    const userItem: ResponseInputMessage = {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: userText }],
    };
    const requestInput: ResponseInputItem[] = [...history, userItem];

    const startedAt = Date.now();
    const userTs = new Date().toISOString();
    let replyContent: string;

    try {
      const { text, response } = await deepseek.replyText(requestInput);
      const elapsedMs = Date.now() - startedAt;
      const usage = response.usage;
      const cached = usage?.input_tokens_details?.cached_tokens ?? 0;

      logger.info(
        `[bot] DeepSeek replied in ${elapsedMs}ms (session=${sessionId}, id=${response.id}, in=${usage?.input_tokens ?? "?"}, cached=${cached}, out=${usage?.output_tokens ?? "?"})`,
      );

      const assistantTs = new Date().toISOString();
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

      const records: SessionRecord[] = [
        {
          type: "item",
          ts: userTs,
          source: "user",
          qqMsgId: event.id,
          item: userItem,
        },
        ...assistantItems.map(
          (item): SessionRecord => ({
            type: "item",
            ts: assistantTs,
            source: "assistant",
            responseId: response.id,
            item,
          }),
        ),
        {
          type: "usage",
          ts: assistantTs,
          responseId: response.id,
          model: response.model,
          usage: response.usage,
        },
      ];

      await sessionStore.appendRecords(sessionId, records);
      replyContent = text || EMPTY_MODEL_REPLY;
    } catch (err) {
      logger.error(`[bot] DeepSeek request failed for msgId=${event.id}`, err);
      replyContent = ERROR_FALLBACK_REPLY;
    }

    const sent = await apiClient.sendC2CMessage(openid, {
      content: replyContent,
      msg_type: 0,
      msg_id: event.id,
      msg_seq: 1,
    });

    logger.info(`[bot] Replied to ${openid} (replyId=${sent.id}, chars=${replyContent.length})`);
  });
}
