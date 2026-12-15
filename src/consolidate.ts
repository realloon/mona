import { loadConfig } from "./config.ts";
import { createLogger } from "./logger.ts";
import { consolidateMemory } from "./memory/consolidate.ts";
import { ModelRegistry } from "./models.ts";
import { DEFAULT_MONA_HOME } from "./session/store.ts";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const result = await consolidateMemory({
    model: new ModelRegistry(config).getConsolidationModel().model,
    monaHome: DEFAULT_MONA_HOME,
    logger,
  });

  if (result.status === "skipped") {
    console.log("Skipped: no unconsolidated notes.");
    return;
  }
  console.log(`Processed: ${result.processedFiles.join(", ")}\nMEMORY.md changed: ${result.changed}\nSummary: ${result.summary}`);
}

main().catch((err) => {
  console.error("[consolidate] Failed:", err);
  process.exit(1);
});
