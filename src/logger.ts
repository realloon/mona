import type { LogLevel } from "./config.ts";

export type { LogLevel };

export interface Logger {
  debug(message: string, meta?: unknown): void;
  info(message: string, meta?: unknown): void;
  warn(message: string, meta?: unknown): void;
  error(message: string, meta?: unknown): void;
}

const PRIORITY: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(level: LogLevel = "info"): Logger {
  const min = PRIORITY[level];
  const emit = (target: LogLevel, fn: (...args: unknown[]) => void) => (message: string, meta?: unknown) => {
    if (PRIORITY[target] < min) return;
    const line = `${formatLocalTs(new Date())} [${target.toUpperCase()}] ${message}`;
    meta !== undefined ? fn(line, meta) : fn(line);
  };
  return {
    debug: emit("debug", console.debug),
    info: emit("info", console.log),
    warn: emit("warn", console.warn),
    error: emit("error", console.error),
  };
}

function formatLocalTs(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
