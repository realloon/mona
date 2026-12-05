import { describe, expect, test } from "bun:test";
import { buildTimeContextText, formatElapsed, formatRfc9557Local } from "../src/agent/time.ts";

describe("time context", () => {
  test("formatRfc9557Local formats local wall clock, offset, IANA zone, and weekday", () => {
    const sample = new Date(2026, 11, 6, 3, 2, 12); // 2026-12-06 03:02:12 Sun
    const formatted = formatRfc9557Local(sample, "Asia/Shanghai");
    expect(formatted).toMatch(
      /^2026-12-06T03:02:12[+-]\d{2}:\d{2}\[Asia\/Shanghai\] \(Sun\)$/,
    );
  });

  test("formatElapsed handles seconds, minutes, hours, days, and negative clamp", () => {
    expect(formatElapsed(-5000)).toBe("0s");
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(42_000)).toBe("42s");
    expect(formatElapsed(82_000)).toBe("1m 22s");
    expect(formatElapsed(300_000)).toBe("5m");
    expect(formatElapsed(3_600_000)).toBe("1h");
    expect(formatElapsed(3_600_000 * 2 + 15 * 60_000)).toBe("2h 15m");
    expect(formatElapsed(86_400_000 * 1 + 3_600_000 * 3 + 5 * 60_000)).toBe("1d 3h 5m");
  });

  test("buildTimeContextText omits elapsed on first turn and includes it on subsequent turns", () => {
    const t1 = new Date(2026, 11, 6, 3, 0, 0);
    const t2 = new Date(2026, 11, 6, 3, 15, 22);

    const first = buildTimeContextText(t1, null, "Asia/Shanghai");
    expect(first).toStartWith("Current time: 2026-12-06T03:00:00");
    expect(first).not.toContain("Elapsed");

    const second = buildTimeContextText(t2, t1, "Asia/Shanghai");
    expect(second).toContain("Current time: 2026-12-06T03:15:22");
    expect(second).toContain("Elapsed since previous message: 15m 22s");
  });
});
