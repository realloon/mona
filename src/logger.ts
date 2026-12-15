import type { LogLevel } from "./config.ts";
import type { QQGatewayLogger } from "./qq/gateway.ts";

export type { LogLevel };

const PRIORITY: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(level: LogLevel = "info"): QQGatewayLogger {
  const min = PRIORITY[level];
  const emit = (target: LogLevel, fn: (...args: unknown[]) => void) => (message: string, meta?: unknown) => {
    if (PRIORITY[target] < min) return;
    const line = `${new Date().toISOString()} [${target.toUpperCase()}] ${message}`;
    meta !== undefined ? fn(line, meta) : fn(line);
  };
  return {
    debug: emit("debug", console.debug),
    info: emit("info", console.log),
    warn: emit("warn", console.warn),
    error: emit("error", console.error),
  };
}
