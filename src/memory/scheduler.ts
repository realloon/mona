import type { DeepSeekClient } from "../deepseek/client.ts";
import type { QQGatewayLogger } from "../qq/gateway.ts";
import { formatLocalMinuteKey, matchesCron, parseCron, type ParsedCron } from "../schedule/cron.ts";
import { consolidateMemory } from "./consolidate.ts";

export interface MemoryConsolidationSchedulerOptions {
  deepseek: DeepSeekClient;
  monaHome: string;
  logger: QQGatewayLogger;
  cronExpression?: string;
  tickIntervalMs?: number;
  now?: () => Date;
}

const DEFAULT_CONSOLIDATION_CRON = "0 4 * * *";
const DEFAULT_TICK_INTERVAL_MS = 30_000;

export class MemoryConsolidationScheduler {
  private readonly deepseek: DeepSeekClient;
  private readonly monaHome: string;
  private readonly logger: QQGatewayLogger;
  private readonly cron: ParsedCron;
  private readonly tickIntervalMs: number;
  private readonly now: () => Date;

  private timer: ReturnType<typeof setInterval> | null = null;
  private lastRunMinute: string | null = null;
  private running = false;

  constructor(options: MemoryConsolidationSchedulerOptions) {
    this.deepseek = options.deepseek;
    this.monaHome = options.monaHome;
    this.logger = options.logger;
    this.cron = parseCron(options.cronExpression ?? DEFAULT_CONSOLIDATION_CRON);
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.now = options.now ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    this.logger.info(
      `[memory] Daily consolidation scheduler started (cron="${this.cron.expression}")`,
    );
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.logger.info("[memory] Daily consolidation scheduler stopped.");
  }

  async tick(date: Date = this.now()): Promise<boolean> {
    if (this.running) return false;
    if (!matchesCron(this.cron, date)) return false;

    const minuteKey = formatLocalMinuteKey(date);
    if (this.lastRunMinute === minuteKey) return false;

    this.lastRunMinute = minuteKey;
    this.running = true;

    try {
      await consolidateMemory({
        deepseek: this.deepseek,
        monaHome: this.monaHome,
        logger: this.logger,
        now: () => date,
      });
      return true;
    } catch (err) {
      this.logger.error("[memory] Scheduled consolidation failed", err);
      return false;
    } finally {
      this.running = false;
    }
  }
}
