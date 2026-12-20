import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "../src/logger.ts";
import { getNextCronDate, matchesCron, parseCron } from "../src/schedule/cron.ts";
import { CronScheduler } from "../src/schedule/scheduler.ts";
import { ScheduleStore } from "../src/schedule/store.ts";
import { executeToolCall, type ScheduleToolContext } from "../src/tools/index.ts";

const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mona-schedule-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("cron parser", () => {
  test("matches daily, stepped, weekday, and Sunday=7 expressions", () => {
    const daily7 = parseCron("0 7 * * *");
    expect(matchesCron(daily7, new Date(2026, 11, 4, 7, 0))).toBe(true);
    expect(matchesCron(daily7, new Date(2026, 11, 4, 7, 1))).toBe(false);
    expect(matchesCron(daily7, new Date(2026, 11, 4, 8, 0))).toBe(false);

    const weekdays = parseCron("*/15 9-17 * * 1-5");
    // 2026-12-04 is Friday (dow=5)
    expect(matchesCron(weekdays, new Date(2026, 11, 4, 9, 30))).toBe(true);
    expect(matchesCron(weekdays, new Date(2026, 11, 4, 9, 31))).toBe(false);
    // 2026-12-06 is Sunday (dow=0)
    expect(matchesCron(weekdays, new Date(2026, 11, 6, 9, 30))).toBe(false);

    const sunday7 = parseCron("0 10 * * 7");
    expect(matchesCron(sunday7, new Date(2026, 11, 6, 10, 0))).toBe(true);
    expect(matchesCron(sunday7, new Date(2026, 11, 7, 10, 0))).toBe(false);
  });

  test("computes next matching date and rejects invalid expressions", () => {
    const daily7 = parseCron("0 7 * * *");
    const nextSameDay = getNextCronDate(daily7, new Date(2026, 11, 4, 6, 30));
    expect(nextSameDay?.getFullYear()).toBe(2026);
    expect(nextSameDay?.getMonth()).toBe(11);
    expect(nextSameDay?.getDate()).toBe(4);
    expect(nextSameDay?.getHours()).toBe(7);
    expect(nextSameDay?.getMinutes()).toBe(0);

    const nextTomorrow = getNextCronDate(daily7, new Date(2026, 11, 4, 7, 0));
    expect(nextTomorrow?.getDate()).toBe(5);
    expect(nextTomorrow?.getHours()).toBe(7);

    expect(() => parseCron("0 7 * *")).toThrow();
    expect(() => parseCron("60 7 * * *")).toThrow();
    expect(() => parseCron("0 25 * * *")).toThrow();
    expect(() => parseCron("0 7 * * 9")).toThrow();
    expect(getNextCronDate(parseCron("0 7 31 2 *"), new Date(2026, 0, 1))).toBeNull();
  });
});

describe("ScheduleStore & CronScheduler & schedule tool", () => {
  test("persists cron jobs across restarts, deduplicates within same minute, and supports tool CRUD", async () => {
    const home = await makeTempHome();
    const store1 = new ScheduleStore({ monaHome: home });

    const scheduleCtx: ScheduleToolContext = {
      create: (p) =>
        p.cron !== undefined
          ? store1.create({ openid: "u1", cron: p.cron, prompt: p.prompt })
          : store1.create({ openid: "u1", delaySeconds: p.delaySeconds, prompt: p.prompt }),
      list: () => store1.list("u1"),
      delete: (id: string) => store1.delete(id, "u1"),
    };

    const createdMsg = await executeToolCall(
      {
        callId: "sc1",
        name: "schedule",
        arguments: JSON.stringify({
          action: "create",
          cron: "0 7 * * *",
          prompt: "跟用户说早安",
        }),
      },
      home,
      { schedule: scheduleCtx },
    );
    expect(createdMsg).toContain("Created recurring schedule sch-");
    expect(createdMsg).toContain("(0 7 * * *)");

    const listed = await executeToolCall(
      { callId: "sc2", name: "schedule", arguments: JSON.stringify({ action: "list" }) },
      home,
      { schedule: scheduleCtx },
    );
    expect(listed).toContain("cron 0 7 * * * | 跟用户说早安");

    // Simulate process restart with a fresh ScheduleStore
    const store2 = new ScheduleStore({ monaHome: home });
    const triggered: string[] = [];
    const scheduler = new CronScheduler({
      store: store2,
      logger: silentLogger,
      onTrigger: async (job) => {
        triggered.push(job.id);
      },
    });

    // Non-matching time does not fire
    await scheduler.tick(new Date(2026, 11, 4, 6, 59, 0));
    expect(triggered.length).toBe(0);

    // Matching minute fires once even across multiple ticks in the same minute
    await scheduler.tick(new Date(2026, 11, 4, 7, 0, 5));
    await scheduler.tick(new Date(2026, 11, 4, 7, 0, 35));
    expect(triggered.length).toBe(1);

    // Next day at 07:00 fires again
    await scheduler.tick(new Date(2026, 11, 5, 7, 0, 10));
    expect(triggered.length).toBe(2);

    // Delete via tool
    const jobId = triggered[0]!;
    const deletedMsg = await executeToolCall(
      { callId: "sc3", name: "schedule", arguments: JSON.stringify({ action: "delete", id: jobId }) },
      home,
      { schedule: scheduleCtx },
    );
    expect(deletedMsg).toBe(`Deleted schedule ${jobId}`);
    expect(await store2.list("u1")).toEqual([]);
  });

  test("creates one-shot countdown task, fires once on schedule, auto-deletes, and validates mutual exclusion", async () => {
    const home = await makeTempHome();
    const baseTime = new Date(2026, 11, 4, 8, 0, 0);
    const store = new ScheduleStore({ monaHome: home, now: () => baseTime });

    const scheduleCtx: ScheduleToolContext = {
      create: (p) =>
        p.cron !== undefined
          ? store.create({ openid: "u1", cron: p.cron, prompt: p.prompt })
          : store.create({ openid: "u1", delaySeconds: p.delaySeconds, prompt: p.prompt }),
      list: () => store.list("u1"),
      delete: (id: string) => store.delete(id, "u1"),
    };

    const createdMsg = await executeToolCall(
      {
        callId: "o1",
        name: "schedule",
        arguments: JSON.stringify({
          action: "create",
          delaySeconds: 90,
          prompt: "提醒喝水",
        }),
      },
      home,
      { schedule: scheduleCtx },
    );
    expect(createdMsg).toContain("Created one-shot schedule sch-");
    expect(createdMsg).toContain("auto-deleted after running");

    const listed = await executeToolCall(
      { callId: "o2", name: "schedule", arguments: JSON.stringify({ action: "list" }) },
      home,
      { schedule: scheduleCtx },
    );
    expect(listed).toContain("once 2026-12-04 08:01 | 提醒喝水");

    const triggered: string[] = [];
    const scheduler = new CronScheduler({
      store: new ScheduleStore({ monaHome: home }),
      logger: silentLogger,
      onTrigger: async (job) => {
        triggered.push(job.prompt);
      },
    });

    // 89s elapsed -> not yet due
    await scheduler.tick(new Date(baseTime.getTime() + 89_000));
    expect(triggered).toEqual([]);

    // 90s elapsed -> fires once and is deleted from store
    await scheduler.tick(new Date(baseTime.getTime() + 90_000));
    expect(triggered).toEqual(["提醒喝水"]);
    expect(await store.list("u1")).toEqual([]);

    // Subsequent tick does not fire again
    await scheduler.tick(new Date(baseTime.getTime() + 120_000));
    expect(triggered).toEqual(["提醒喝水"]);

    // Mutual exclusion and validation
    const bothErr = await executeToolCall(
      {
        callId: "o3",
        name: "schedule",
        arguments: JSON.stringify({ action: "create", cron: "0 7 * * *", delaySeconds: 60, prompt: "x" }),
      },
      home,
      { schedule: scheduleCtx },
    );
    expect(bothErr).toBe("error: schedule create accepts either 'cron' or 'delaySeconds', not both");

    const neitherErr = await executeToolCall(
      {
        callId: "o4",
        name: "schedule",
        arguments: JSON.stringify({ action: "create", prompt: "x" }),
      },
      home,
      { schedule: scheduleCtx },
    );
    expect(neitherErr).toBe("error: schedule create requires either 'cron' or 'delaySeconds'");

    // Impossible date cron (Feb 31) is rejected without persisting a dead job
    const impossibleErr = await executeToolCall(
      {
        callId: "o5",
        name: "schedule",
        arguments: JSON.stringify({ action: "create", cron: "0 7 31 2 *", prompt: "never" }),
      },
      home,
      { schedule: scheduleCtx },
    );
    expect(impossibleErr).toContain("matches no future date");
    expect(await store.list("u1")).toEqual([]);
  });
});
