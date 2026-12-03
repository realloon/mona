import type { DeepSeekClient } from "./deepseek/client.ts";
import type { QQApiClient } from "./qq/client.ts";
import type { QQGateway, QQGatewayLogger } from "./qq/gateway.ts";
import type { C2CMessageCreateEvent } from "./qq/types.ts";

export interface RegisterC2CChatOptions {
  gateway: QQGateway;
  apiClient: QQApiClient;
  deepseek: DeepSeekClient;
  logger: QQGatewayLogger;
  maxSeenIds?: number;
}

const EMPTY_INPUT_REPLY = "目前仅支持文字消息，发一段文字跟我聊聊吧。";
const EMPTY_MODEL_REPLY = "（模型未返回有效文本内容）";
const ERROR_FALLBACK_REPLY = "抱歉，请求模型时出了点问题，请稍后再试。";

export function registerC2CChatHandler(options: RegisterC2CChatOptions): () => void {
  const { gateway, apiClient, deepseek, logger, maxSeenIds = 1000 } = options;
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

    const startedAt = Date.now();
    let replyContent: string;

    try {
      const { text, response } = await deepseek.replyText(userText);
      const elapsedMs = Date.now() - startedAt;
      const usage = response.usage;

      logger.info(
        `[bot] DeepSeek replied in ${elapsedMs}ms (id=${response.id}, in=${usage?.input_tokens ?? "?"}, out=${usage?.output_tokens ?? "?"})`,
      );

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
