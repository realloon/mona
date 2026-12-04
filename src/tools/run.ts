import { mkdir } from "node:fs/promises";
import { basename, extname } from "node:path";
import { parseObject, rejectUnknownProperties, requiredString } from "./args.ts";
import type { FunctionToolDefinition, ToolCall } from "./types.ts";

export const RUN_TOOL_NAME = "run";
const MAX_OUTPUT_BYTES = 50 * 1024;
const DEFAULT_RUN_TIMEOUT_MS = 120_000;

interface ShellSpec {
  path: string;
  arg: string;
  dialect: string;
}

function resolveShell(): ShellSpec {
  const envShell = process.env.SHELL?.trim();
  if (envShell) {
    const base = basename(envShell);
    const ext = extname(base);
    const dialect = (ext ? base.slice(0, -ext.length) : base).toLowerCase();
    return { path: envShell, arg: "-c", dialect };
  }

  return { path: "/bin/sh", arg: "-c", dialect: "sh" };
}

const shellSpec = resolveShell();

export const runToolDefinition: FunctionToolDefinition = {
  type: "function",
  name: RUN_TOOL_NAME,
  description: `Run a shell command non-interactively using ${shellSpec.dialect} (avoid prompts, disable pagers, and do not leave processes hanging). Appends [exit code N]; check it and investigate failures.`,
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "The shell command to execute." },
    },
    required: ["command"],
    additionalProperties: false,
  },
};

export async function executeRunTool(
  call: ToolCall,
  workingDirectory: string,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<string> {
  const root = parseObject(call.arguments, RUN_TOOL_NAME);
  rejectUnknownProperties(root, RUN_TOOL_NAME, ["command"]);
  const command = requiredString(root, RUN_TOOL_NAME, "command");

  await mkdir(workingDirectory, { recursive: true });

  const timeoutMs = options?.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const proc = Bun.spawn([shellSpec.path, shellSpec.arg, command], {
    cwd: workingDirectory,
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // Process may have already exited
    }
  }, timeoutMs);

  const onAbort = () => {
    try {
      proc.kill();
    } catch {
      // Ignore kill errors
    }
  };
  options?.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (options?.signal?.aborted) {
      throw new Error("command execution aborted");
    }

    const raw = `${stdout}${stderr}`.trimEnd();
    const output = truncateOutput(raw);
    const statusLine = timedOut
      ? `[command timed out after ${Math.round(timeoutMs / 1000)}s; exit code ${exitCode}]`
      : `[exit code ${exitCode}]`;

    return output ? `${output}\n${statusLine}` : statusLine;
  } finally {
    clearTimeout(timer);
    options?.signal?.removeEventListener("abort", onAbort);
  }
}

export function truncateOutput(text: string, maxBytes = MAX_OUTPUT_BYTES): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }

  let remaining = maxBytes;
  let endIndex = 0;

  for (const ch of text) {
    const byteLen = Buffer.byteLength(ch, "utf8");
    if (byteLen > remaining) break;
    remaining -= byteLen;
    endIndex += ch.length;
  }

  return `${text.slice(0, endIndex)}\n[output truncated; exceeded ${Math.round(maxBytes / 1024)} KB limit]`;
}
