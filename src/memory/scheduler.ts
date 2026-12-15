import type { LanguageModel } from "../ai/index.ts";
import type { QQGatewayLogger } from "../qq/gateway.ts";
import { formatLocalMinuteKey, matchesCron, parseCron, type ParsedCron } from "../schedule/cron.ts";
import { consolidateMemory } from "./consolidate.ts";

export interface MemoryConsolidationSchedulerOptions {
  model: LanguageModel;
  monaHome: string;
  logger: QQGatewayLogger;
  cronExpression?: string;
  tickIntervalMs?: number;
  now?: () => Date;
}

export class MemoryConsolidationScheduler {
  private readonly cron: ParsedCron;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastRunMinute: string | null = null;
  private running = false;

  constructor(private readonly opts: MemoryConsolidationSchedulerOptions) {
    this.cron = parseCron(opts.cronExpression ?? "0 4 * * *");
  }

  start(): void {
    if (this.timer) return;
    this.opts.logger.info(`[memory] Daily consolidation scheduler started (cron="${this.cron.expression}")`);
    this.timer = setInterval(() => void this.tick(), this.opts.tickIntervalMs ?? 30_000);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.opts.logger.info("[memory] Daily consolidation scheduler stopped.");
  }

  async tick(date: Date = this.opts.now?.() ?? new Date()): Promise<boolean> {
    if (this.running || !matchesCron(this.cron, date)) return false;
    const minuteKey = formatLocalMinuteKey(date);
    if (this.lastRunMinute === minuteKey) return false;

    this.lastRunMinute = minuteKey;
    this.running = true;
    try {
      await consolidateMemory({ model: this.opts.model, monaHome: this.opts.monaHome, logger: this.opts.logger, now: () => date });
      return true;
    } catch (err) {
      this.opts.logger.error("[memory] Scheduled consolidation failed", err);
      return false;
    } finally {
      this.running = false;
    }
  }
}
