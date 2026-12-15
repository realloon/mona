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

export class CronScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly runningJobIds = new Set<string>();

  constructor(private readonly opts: CronSchedulerOptions) {}

  start(): void {
    if (this.timer) return;
    const interval = this.opts.tickIntervalMs ?? 5_000;
    this.opts.logger.info(`[scheduler] Started (interval=${interval}ms)`);
    void this.tick();
    this.timer = setInterval(() => void this.tick(), interval);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    this.opts.logger.info("[scheduler] Stopped.");
  }

  async tick(date: Date = this.opts.now?.() ?? new Date()): Promise<void> {
    let jobs: ScheduleJob[];
    try {
      jobs = await this.opts.store.list();
    } catch (err) {
      this.opts.logger.error("[scheduler] Failed to load schedules", err);
      return;
    }
    if (jobs.length === 0) return;

    const minuteKey = formatLocalMinuteKey(date);
    const nowMs = date.getTime();
    const dueJobs = jobs.filter((job) => {
      if (this.runningJobIds.has(job.id)) return false;
      if (job.kind === "once") {
        const runAtMs = Date.parse(job.runAt);
        return Number.isFinite(runAtMs) && nowMs >= runAtMs;
      }
      if (job.lastRunMinute === minuteKey) return false;
      try {
        return matchesCron(parseCron(job.cron), date);
      } catch (err) {
        this.opts.logger.warn(`[scheduler] Skipping invalid cron for job ${job.id}: ${job.cron}`, err);
        return false;
      }
    });

    await Promise.all(
      dueJobs.map(async (job) => {
        this.runningJobIds.add(job.id);
        try {
          if (job.kind === "once") {
            await this.opts.store.delete(job.id);
            this.opts.logger.info(`[scheduler] Triggering one-shot job ${job.id} for ${job.openid}`);
          } else {
            await this.opts.store.markRan(job.id, minuteKey);
            this.opts.logger.info(`[scheduler] Triggering job ${job.id} (${job.cron}) for ${job.openid}`);
          }
          await this.opts.onTrigger(job, date);
        } catch (err) {
          this.opts.logger.error(`[scheduler] Job ${job.id} failed`, err);
        } finally {
          this.runningJobIds.delete(job.id);
        }
      }),
    );
  }
}
