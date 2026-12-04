import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_MONA_HOME } from "../session/store.ts";
import { getNextCronDate, parseCron } from "./cron.ts";

export interface CronScheduleJob {
  id: string;
  openid: string;
  kind: "cron";
  cron: string;
  prompt: string;
  createdAt: string;
  lastRunMinute?: string;
}

export interface OnceScheduleJob {
  id: string;
  openid: string;
  kind: "once";
  runAt: string;
  prompt: string;
  createdAt: string;
}

export type ScheduleJob = CronScheduleJob | OnceScheduleJob;

export type CreateScheduleParams =
  | { openid: string; cron: string; delaySeconds?: undefined; prompt: string }
  | { openid: string; delaySeconds: number; cron?: undefined; prompt: string };

interface ScheduleFileData {
  version: 1;
  jobs: ScheduleJob[];
}

export interface ScheduleStoreOptions {
  monaHome?: string;
  now?: () => Date;
}

export class ScheduleStore {
  readonly filePath: string;
  private readonly monaHome: string;
  private readonly now: () => Date;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: ScheduleStoreOptions = {}) {
    this.monaHome = options.monaHome ?? DEFAULT_MONA_HOME;
    this.filePath = join(this.monaHome, "schedules.json");
    this.now = options.now ?? (() => new Date());
  }

  async list(openid?: string): Promise<ScheduleJob[]> {
    const data = await this.readData();
    if (!openid) {
      return data.jobs;
    }
    return data.jobs.filter((job) => job.openid === openid);
  }

  async create(
    params: CreateScheduleParams,
  ): Promise<{ job: ScheduleJob; nextRunAt: Date | null }> {
    const prompt = params.prompt.trim();
    if (!prompt) {
      throw new Error("schedule prompt must not be empty");
    }

    if (params.cron !== undefined) {
      const parsed = parseCron(params.cron);
      return this.withWriteLock(async () => {
        const data = await this.readData();
        const nowDate = this.now();
        const job: CronScheduleJob = {
          id: `sch-${randomBytes(4).toString("hex")}`,
          openid: params.openid,
          kind: "cron",
          cron: parsed.expression,
          prompt,
          createdAt: nowDate.toISOString(),
        };

        await this.writeData({
          version: 1,
          jobs: [...data.jobs, job],
        });

        return {
          job,
          nextRunAt: getNextCronDate(parsed, nowDate),
        };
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

      await this.writeData({
        version: 1,
        jobs: [...data.jobs, job],
      });

      return {
        job,
        nextRunAt: runAtDate,
      };
    });
  }

  async delete(id: string, openid?: string): Promise<boolean> {
    return this.withWriteLock(async () => {
      const data = await this.readData();
      const nextJobs = data.jobs.filter(
        (job) => !(job.id === id && (openid === undefined || job.openid === openid)),
      );
      if (nextJobs.length === data.jobs.length) {
        return false;
      }

      await this.writeData({
        version: 1,
        jobs: nextJobs,
      });
      return true;
    });
  }

  async markRan(id: string, minuteKey: string): Promise<void> {
    await this.withWriteLock(async () => {
      const data = await this.readData();
      let changed = false;
      const nextJobs = data.jobs.map((job) => {
        if (job.id !== id || job.kind !== "cron") return job;
        changed = true;
        return { ...job, lastRunMinute: minuteKey };
      });

      if (changed) {
        await this.writeData({
          version: 1,
          jobs: nextJobs,
        });
      }
    });
  }

  private async withWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.writeChain;
    let release!: () => void;
    this.writeChain = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private async readData(): Promise<ScheduleFileData> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<ScheduleFileData>;
      if (parsed && Array.isArray(parsed.jobs)) {
        return { version: 1, jobs: parsed.jobs };
      }
      return { version: 1, jobs: [] };
    } catch (err) {
      if (isNotFoundError(err)) {
        return { version: 1, jobs: [] };
      }
      throw err;
    }
  }

  private async writeData(data: ScheduleFileData): Promise<void> {
    await mkdir(this.monaHome, { recursive: true });
    const tmpPath = `${this.filePath}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    await rename(tmpPath, this.filePath);
  }
}

function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "ENOENT"
  );
}
