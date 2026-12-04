import type { QQGatewayLogger } from "../qq/gateway.ts";
import { formatLocalMinuteKey, matchesCron, parseCron } from "./cron.ts";
import type { ScheduleJob, ScheduleStore } from "./store.ts";

export interface CronSchedulerOptions {
  store: ScheduleStore;
  onTrigger: (job: ScheduleJob, triggeredAt: Date) => Promise<void>;
  logger: QQGatewayLogger;
  tickIntervalMs?: number;
  now?: () => Date;
}

const DEFAULT_TICK_INTERVAL_MS = 5_000;

export class CronScheduler {
  private readonly store: ScheduleStore;
  private readonly onTrigger: (job: ScheduleJob, triggeredAt: Date) => Promise<void>;
  private readonly logger: QQGatewayLogger;
  private readonly tickIntervalMs: number;
  private readonly now: () => Date;

  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly runningJobIds = new Set<string>();

  constructor(options: CronSchedulerOptions) {
    this.store = options.store;
    this.onTrigger = options.onTrigger;
    this.logger = options.logger;
    this.tickIntervalMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
    this.now = options.now ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    this.logger.info(`[scheduler] Started (interval=${this.tickIntervalMs}ms)`);
    void this.tick();
    this.timer = setInterval(() => {
      void this.tick();
    }, this.tickIntervalMs);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.logger.info("[scheduler] Stopped.");
  }

  async tick(date: Date = this.now()): Promise<void> {
    let jobs: ScheduleJob[];
    try {
      jobs = await this.store.list();
    } catch (err) {
      this.logger.error("[scheduler] Failed to load schedules", err);
      return;
    }

    if (jobs.length === 0) return;

    const minuteKey = formatLocalMinuteKey(date);
    const nowMs = date.getTime();
    const dueJobs: ScheduleJob[] = [];

    for (const job of jobs) {
      if (this.runningJobIds.has(job.id)) {
        continue;
      }

      if (job.kind === "once") {
        const runAtMs = Date.parse(job.runAt);
        if (Number.isFinite(runAtMs) && nowMs >= runAtMs) {
          dueJobs.push(job);
        }
        continue;
      }

      if (job.lastRunMinute === minuteKey) {
        continue;
      }

      try {
        const parsed = parseCron(job.cron);
        if (matchesCron(parsed, date)) {
          dueJobs.push(job);
        }
      } catch (err) {
        this.logger.warn(`[scheduler] Skipping invalid cron for job ${job.id}: ${job.cron}`, err);
      }
    }

    await Promise.all(
      dueJobs.map(async (job) => {
        this.runningJobIds.add(job.id);
        try {
          if (job.kind === "once") {
            await this.store.delete(job.id);
            this.logger.info(`[scheduler] Triggering one-shot job ${job.id} for ${job.openid}`);
          } else {
            await this.store.markRan(job.id, minuteKey);
            this.logger.info(`[scheduler] Triggering job ${job.id} (${job.cron}) for ${job.openid}`);
          }
          await this.onTrigger(job, date);
        } catch (err) {
          this.logger.error(`[scheduler] Job ${job.id} failed`, err);
        } finally {
          this.runningJobIds.delete(job.id);
        }
      }),
    );
  }
}
