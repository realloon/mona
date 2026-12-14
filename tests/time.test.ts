import { describe, expect, test } from "bun:test";
import { formatElapsed } from "../src/agent/time.ts";

describe("time context", () => {
  test("formatElapsed handles seconds, minutes, hours, days, and negative clock clamp", () => {
    expect(formatElapsed(-5000)).toBe("0s");
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(42_000)).toBe("42s");
    expect(formatElapsed(82_000)).toBe("1m 22s");
    expect(formatElapsed(300_000)).toBe("5m");
    expect(formatElapsed(3_600_000)).toBe("1h");
    expect(formatElapsed(3_600_000 * 2 + 15 * 60_000)).toBe("2h 15m");
    expect(formatElapsed(86_400_000 * 1 + 3_600_000 * 3 + 5 * 60_000)).toBe("1d 3h 5m");
  });
});
