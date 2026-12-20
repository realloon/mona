import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { registerC2CChatHandler, runScheduledJob } from "./bot.ts";
import { loadConfig } from "./config.ts";
import { DeepSeekClient } from "./deepseek/client.ts";
import { createLogger } from "./logger.ts";
import { MemoryConsolidationScheduler } from "./memory/scheduler.ts";
import { ModelRegistry } from "./models.ts";
import { QQTokenManager } from "./qq/auth.ts";
import { QQApiClient } from "./qq/client.ts";
import { QQGateway } from "./qq/gateway.ts";
import { syncC2CCommandPanel } from "./qq/panel.ts";
import { Intents } from "./qq/types.ts";
import { CronScheduler } from "./schedule/scheduler.ts";
import { ScheduleStore } from "./schedule/store.ts";
import { SessionStore } from "./session/store.ts";
import { createDefaultTools } from "./tools/index.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const tools = createDefaultTools();
  const models = new ModelRegistry(config);
  const tokenManager = new QQTokenManager({ appId: config.qq.appId, appSecret: config.qq.appSecret, logger });
  const apiClient = new QQApiClient({ tokenManager, logger });
  const deepseek = new DeepSeekClient({ apiKey: config.deepseek.apiKey });

  const sessionStore = new SessionStore();
  await mkdir(join(sessionStore.monaHome, "notes"), { recursive: true });
  const scheduleStore = new ScheduleStore({ monaHome: sessionStore.monaHome });
  let scheduler: CronScheduler | null = null;
  let memoryScheduler: MemoryConsolidationScheduler | null = null;
  const gateway = new QQGateway({
    tokenManager,
    apiClient,
    intents: Intents.GROUP_AND_C2C_EVENT,
    logger,
    onFatalClose: () => {
      memoryScheduler?.stop();
      scheduler?.stop();
      setTimeout(() => process.exit(1), 200).unref();
    },
  });

  const executorOptions = { apiClient, models, deepseek, sessionStore, scheduleStore, workspace: sessionStore.monaHome, tools, logger };
  registerC2CChatHandler({ ...executorOptions, gateway });

  scheduler = new CronScheduler({
    store: scheduleStore,
    logger,
    onTrigger: (job, triggeredAt) => runScheduledJob(executorOptions, job, triggeredAt),
  });
  memoryScheduler = new MemoryConsolidationScheduler({
    model: models.getConsolidationModel().model,
    monaHome: sessionStore.monaHome,
    logger,
  });

  let shuttingDown = false;
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      if (shuttingDown) process.exit(130);
      shuttingDown = true;
      logger.info(`[main] Shutting down (${sig})`);
      memoryScheduler?.stop();
      scheduler?.stop();
      gateway.stop();
      setTimeout(() => process.exit(0), 500).unref();
    });
  }

  try {
    await syncC2CCommandPanel(apiClient, logger);
  } catch (err) {
    logger.warn("[main] Failed to sync C2C command panel", err);
  }
  scheduler.start();
  memoryScheduler.start();
  await gateway.start();
}

main().catch((err) => {
  console.error("[main] Fatal startup error:", err);
  process.exit(1);
});
