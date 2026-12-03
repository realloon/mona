export interface AppConfig {
  qq: {
    appId: string;
    appSecret: string;
    apiBaseUrl: string;
    tokenUrl: string;
  };
  logLevel: "debug" | "info" | "warn" | "error";
}

function requireEnv(env: Record<string, string | undefined>, key: string): string {
  const value = env[key]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
  return value;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const logLevelRaw = (env.LOG_LEVEL ?? "info").toLowerCase();
  const logLevel =
    logLevelRaw === "debug" ||
    logLevelRaw === "info" ||
    logLevelRaw === "warn" ||
    logLevelRaw === "error"
      ? logLevelRaw
      : "info";

  return {
    qq: {
      appId: requireEnv(env, "QQ_APP_ID"),
      appSecret: requireEnv(env, "QQ_APP_SECRET"),
      apiBaseUrl: (env.QQ_API_BASE_URL ?? "https://api.bot.qq.com").replace(/\/+$/, ""),
      tokenUrl: env.QQ_TOKEN_URL ?? "https://api.bot.qq.com/app/getAppAccessToken",
    },
    logLevel,
  };
}
