import { registerC2CChatHandler } from "./bot.ts";
import { loadConfig } from "./config.ts";
import { DeepSeekClient } from "./deepseek/client.ts";
import { createLogger } from "./logger.ts";
import { QQTokenManager } from "./qq/auth.ts";
import { QQApiClient } from "./qq/client.ts";
import { QQGateway } from "./qq/gateway.ts";
import { Intents } from "./qq/types.ts";
import { SessionStore } from "./session/store.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);

  const tokenManager = new QQTokenManager({
    appId: config.qq.appId,
    appSecret: config.qq.appSecret,
  });

  const apiClient = new QQApiClient({ tokenManager });

  const deepseek = new DeepSeekClient({
    apiKey: config.deepseek.apiKey,
    defaultModel: config.deepseek.model,
  });

  const sessionStore = new SessionStore();

  const gateway = new QQGateway({
    tokenManager,
    apiClient,
    intents: Intents.GROUP_AND_C2C_EVENT,
    logger,
  });

  registerC2CChatHandler({ gateway, apiClient, deepseek, sessionStore, logger });

  const shutdown = (signal: string) => {
    logger.info(`[main] Received ${signal}, shutting down...`);
    gateway.stop();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  logger.info(
    `[main] Starting Mona QQ Bot (model=${config.deepseek.model}, home=${sessionStore.monaHome})...`,
  );
  await gateway.start();
}

main().catch((err) => {
  console.error("[main] Fatal startup error:", err);
  process.exit(1);
});
