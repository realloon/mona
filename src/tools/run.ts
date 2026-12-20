import { mkdir } from "node:fs/promises";
import { basename, extname } from "node:path";
import { parseObject, requiredString, type ToolCall, type ToolDefinition } from "./args.ts";

export const RUN_TOOL_NAME = "run";
const MAX_OUTPUT_BYTES = 50 * 1024;

const shellPath = process.env.SHELL?.trim() || "/bin/sh";
const shellBase = basename(shellPath);
const shellDialect = (extname(shellBase) ? shellBase.slice(0, -extname(shellBase).length) : shellBase).toLowerCase();

export const runToolDefinition: ToolDefinition = {
  name: RUN_TOOL_NAME,
  description: `Run a shell command non-interactively using ${shellDialect} (avoid prompts, disable pagers, and do not leave processes hanging). Appends [exit code N]; check it and investigate failures.`,
  parameters: {
    type: "object",
    properties: { command: { type: "string", description: "The shell command to execute." } },
    required: ["command"],
    additionalProperties: false,
  },
};

export async function executeRunTool(
  call: ToolCall,
  workingDirectory: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string> {
  const root = parseObject(call.arguments, RUN_TOOL_NAME, ["command"]);
  const command = requiredString(root, RUN_TOOL_NAME, "command");
  await mkdir(workingDirectory, { recursive: true });

  const timeoutMs = options?.timeoutMs ?? 120_000;
  const proc = Bun.spawn([shellPath, "-c", command], { cwd: workingDirectory, stdout: "pipe", stderr: "pipe" });
  let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
  const killSafe = () => {
    try { proc.kill("SIGTERM"); } catch {}
    forceKillTimer ??= setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 2_000);
    forceKillTimer.unref();
  };

  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; killSafe(); }, timeoutMs);
  options?.signal?.addEventListener("abort", killSafe, { once: true });

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (options?.signal?.aborted) throw new Error("command execution aborted");

    const output = truncateOutput(`${stdout}${stderr}`.trimEnd());
    const status = timedOut
      ? `[command timed out after ${Math.round(timeoutMs / 1000)}s; exit code ${exitCode}]`
      : `[exit code ${exitCode}]`;
    return output ? `${output}\n${status}` : status;
  } finally {
    clearTimeout(timer);
    if (forceKillTimer) clearTimeout(forceKillTimer);
    options?.signal?.removeEventListener("abort", killSafe);
  }
}

export function truncateOutput(text: string, maxBytes = MAX_OUTPUT_BYTES): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let remaining = maxBytes;
  let end = 0;
  for (const ch of text) {
    const len = Buffer.byteLength(ch, "utf8");
    if (len > remaining) break;
    remaining -= len;
    end += ch.length;
  }
  return `${text.slice(0, end)}\n[output truncated; exceeded ${Math.round(maxBytes / 1024)} KB limit]`;
}
