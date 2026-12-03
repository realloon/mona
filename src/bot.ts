import type { QQApiClient } from "./qq/client.ts";
import type { QQGateway, QQGatewayLogger } from "./qq/gateway.ts";
import type { C2CMessageCreateEvent } from "./qq/types.ts";

export interface RegisterPongBotOptions {
  gateway: QQGateway;
  apiClient: QQApiClient;
  logger: QQGatewayLogger;
  maxSeenIds?: number;
}

export function registerC2CPongHandler(options: RegisterPongBotOptions): () => void {
  const { gateway, apiClient, logger, maxSeenIds = 1000 } = options;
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

    logger.info(
      `[bot] C2C message from ${openid} (msgId=${event.id}): ${JSON.stringify(event.content)}`,
    );

    const reply = await apiClient.sendC2CMessage(openid, {
      content: "pong",
      msg_type: 0,
      msg_id: event.id,
      msg_seq: 1,
    });

    logger.info(`[bot] Replied "pong" to ${openid} (replyId=${reply.id})`);
  });
}
