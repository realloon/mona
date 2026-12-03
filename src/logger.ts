import type { QQGatewayLogger } from "./qq/gateway.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function createLogger(level: LogLevel = "info"): QQGatewayLogger {
  const minPriority = LEVEL_PRIORITY[level];

  const write = (
    target: LogLevel,
    fn: (...args: unknown[]) => void,
    message: string,
    meta?: unknown,
  ) => {
    if (LEVEL_PRIORITY[target] < minPriority) return;
    const prefix = `${new Date().toISOString()} [${target.toUpperCase()}]`;
    if (meta !== undefined) {
      fn(`${prefix} ${message}`, meta);
    } else {
      fn(`${prefix} ${message}`);
    }
  };

  return {
    debug: (msg, meta) => write("debug", console.debug, msg, meta),
    info: (msg, meta) => write("info", console.log, msg, meta),
    warn: (msg, meta) => write("warn", console.warn, msg, meta),
    error: (msg, meta) => write("error", console.error, msg, meta),
  };
}
