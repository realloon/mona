import { DeepSeekClient } from "./deepseek/client.ts";
import { createLogger } from "./logger.ts";
import { consolidateMemory } from "./memory/consolidate.ts";
import { DEFAULT_MONA_HOME } from "./session/store.ts";

async function main(): Promise<void> {
  const apiKey = process.env.DEEPSEEK_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Missing required environment variable: DEEPSEEK_API_KEY");
  }

  const model = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-flash";
  const logLevelRaw = (process.env.LOG_LEVEL ?? "info").toLowerCase();
  const logLevel =
    logLevelRaw === "debug" ||
    logLevelRaw === "info" ||
    logLevelRaw === "warn" ||
    logLevelRaw === "error"
      ? logLevelRaw
      : "info";

  const logger = createLogger(logLevel);
  const deepseek = new DeepSeekClient({ apiKey, defaultModel: model });

  const result = await consolidateMemory({
    deepseek,
    monaHome: DEFAULT_MONA_HOME,
    logger,
  });

  if (result.status === "skipped") {
    console.log("Skipped: no unconsolidated notes.");
    return;
  }

  console.log(`Processed: ${result.processedFiles.join(", ")}`);
  console.log(`MEMORY.md changed: ${result.changed}`);
  console.log(`Summary: ${result.summary}`);
}

main().catch((err) => {
  console.error("[consolidate] Failed:", err);
  process.exit(1);
});
