import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createMutex, readJsonOrDefault, writeAtomic } from "../fs.ts";
import { DEFAULT_MONA_HOME } from "../session/store.ts";
import { getNextCronDate, parseCron } from "./cron.ts";

export interface CronScheduleJob { id: string; openid: string; kind: "cron"; cron: string; prompt: string; createdAt: string; lastRunMinute?: string; }
export interface OnceScheduleJob { id: string; openid: string; kind: "once"; runAt: string; prompt: string; createdAt: string; }
export type ScheduleJob = CronScheduleJob | OnceScheduleJob;

export type CreateScheduleParams =
  | { openid: string; cron: string; delaySeconds?: undefined; prompt: string }
  | { openid: string; delaySeconds: number; cron?: undefined; prompt: string };

interface ScheduleFileData { version: 1; jobs: ScheduleJob[]; }

export class ScheduleStore {
  readonly filePath: string;
  private readonly now: () => Date;
  private readonly withWriteLock = createMutex();

  constructor(options: { monaHome?: string; now?: () => Date } = {}) {
    this.filePath = join(options.monaHome ?? DEFAULT_MONA_HOME, "schedules.json");
    this.now = options.now ?? (() => new Date());
  }

  async list(openid?: string): Promise<ScheduleJob[]> {
    const { jobs } = await this.readData();
    return openid ? jobs.filter((j) => j.openid === openid) : jobs;
  }

  async create(params: CreateScheduleParams): Promise<{ job: ScheduleJob; nextRunAt: Date | null }> {
    const prompt = params.prompt.trim();
    if (!prompt) throw new Error("schedule prompt must not be empty");

    if (params.cron !== undefined) {
      const parsed = parseCron(params.cron);
      return this.withWriteLock(async () => {
        const nowDate = this.now();
        const nextRunAt = getNextCronDate(parsed, nowDate);
        if (!nextRunAt) {
          throw new Error(`Invalid cron expression '${params.cron}': matches no future date`);
        }
        const data = await this.readData();
        const job: CronScheduleJob = {
          id: `sch-${randomBytes(4).toString("hex")}`,
          openid: params.openid,
          kind: "cron",
          cron: parsed.expression,
          prompt,
          createdAt: nowDate.toISOString(),
        };
        await this.writeData({ version: 1, jobs: [...data.jobs, job] });
        return { job, nextRunAt };
      });
    }

    const delaySeconds = params.delaySeconds;
    if (!Number.isInteger(delaySeconds) || delaySeconds < 1) {
      throw new Error("schedule delaySeconds must be a positive integer");
    }

    return this.withWriteLock(async () => {
      const data = await this.readData();
      const nowDate = this.now();
      const runAtDate = new Date(nowDate.getTime() + delaySeconds * 1000);
      const job: OnceScheduleJob = {
        id: `sch-${randomBytes(4).toString("hex")}`,
        openid: params.openid,
        kind: "once",
        runAt: runAtDate.toISOString(),
        prompt,
        createdAt: nowDate.toISOString(),
      };
      await this.writeData({ version: 1, jobs: [...data.jobs, job] });
      return { job, nextRunAt: runAtDate };
    });
  }

  async delete(id: string, openid?: string): Promise<boolean> {
    return this.withWriteLock(async () => {
      const data = await this.readData();
      const jobs = data.jobs.filter((j) => !(j.id === id && (openid === undefined || j.openid === openid)));
      if (jobs.length === data.jobs.length) return false;
      await this.writeData({ version: 1, jobs });
      return true;
    });
  }

  async markRan(id: string, minuteKey: string): Promise<void> {
    await this.withWriteLock(async () => {
      const data = await this.readData();
      let changed = false;
      const jobs = data.jobs.map((j) => {
        if (j.id !== id || j.kind !== "cron") return j;
        changed = true;
        return { ...j, lastRunMinute: minuteKey };
      });
      if (changed) await this.writeData({ version: 1, jobs });
    });
  }

  private async readData(): Promise<ScheduleFileData> {
    const parsed = await readJsonOrDefault<Partial<ScheduleFileData>>(this.filePath, {});
    return { version: 1, jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [] };
  }

  private writeData(data: ScheduleFileData): Promise<void> {
    return writeAtomic(this.filePath, `${JSON.stringify(data, null, 2)}\n`);
  }
}
