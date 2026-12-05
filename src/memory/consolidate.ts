import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { extractOutputText, type DeepSeekClient } from "../deepseek/client.ts";
import type { QQGatewayLogger } from "../qq/gateway.ts";
import { DEFAULT_MONA_HOME } from "../session/store.ts";
import { listUnconsolidatedNotes, markNotesConsolidated } from "./notes.ts";

export interface ConsolidateMemoryOptions {
  deepseek: DeepSeekClient;
  monaHome?: string;
  logger: QQGatewayLogger;
  now?: () => Date;
}

export interface ConsolidationResult {
  status: "skipped" | "completed";
  processedFiles: string[];
  changed: boolean;
  summary: string;
}

const MEMORY_FILENAME = "MEMORY.md";

export const CONSOLIDATION_INSTRUCTIONS = readFileSync(
  new URL("./prompt.md", import.meta.url),
  "utf8",
).trim();

function formatLocalDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export async function consolidateMemory(
  options: ConsolidateMemoryOptions,
): Promise<ConsolidationResult> {
  const { deepseek, monaHome = DEFAULT_MONA_HOME, logger, now = () => new Date() } = options;

  const unconsolidated = await listUnconsolidatedNotes(monaHome);
  if (unconsolidated.length === 0) {
    logger.info("[memory] No unconsolidated notes found; skipping consolidation.");
    return {
      status: "skipped",
      processedFiles: [],
      changed: false,
      summary: "没有待整理的笔记",
    };
  }

  const memoryPath = join(monaHome, MEMORY_FILENAME);
  const existingMemory = await readTextOrEmpty(memoryPath);
  const currentDate = now();

  const notesBlock = unconsolidated
    .map((note) => `## ${note.filename}\n\n${note.content}`)
    .join("\n\n---\n\n");

  const userPrompt = [
    `Today's local date: ${formatLocalDate(currentDate)}`,
    "",
    "# Current ~/.mona/MEMORY.md",
    "",
    existingMemory || "(empty)",
    "",
    "# Unconsolidated Daily Notes",
    "",
    notesBlock,
  ].join("\n");

  logger.info(
    `[memory] Consolidating ${unconsolidated.length} note file(s): ${unconsolidated.map((n) => n.filename).join(", ")}`,
  );

  const response = await deepseek.createResponse({
    instructions: CONSOLIDATION_INSTRUCTIONS,
    input: userPrompt,
    tools: [],
  });

  const rawText = extractOutputText(response);
  const parsed = parseConsolidationOutput(rawText);
  const nextMemory = parsed.memory.trim();
  const normalizedExisting = existingMemory.trim();
  const changed = nextMemory !== normalizedExisting;

  if (changed) {
    await writeFileAtomic(memoryPath, nextMemory ? `${nextMemory}\n` : "");
  }

  await markNotesConsolidated(monaHome, unconsolidated, currentDate);

  const processedFiles = unconsolidated.map((n) => n.filename);
  logger.info(
    `[memory] Consolidation finished (files=${processedFiles.length}, changed=${changed}): ${parsed.summary}`,
  );

  return {
    status: "completed",
    processedFiles,
    changed,
    summary: parsed.summary,
  };
}

export function parseConsolidationOutput(rawText: string): { memory: string; summary: string } {
  const trimmed = rawText.trim();
  const unwrapped = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(unwrapped);
  } catch (err) {
    throw new Error(`Failed to parse consolidation JSON output: ${trimmed}`, { cause: err });
  }

  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { memory?: unknown }).memory !== "string"
  ) {
    throw new Error(`Invalid consolidation output shape: ${trimmed}`);
  }

  const obj = parsed as { memory: string; summary?: unknown };
  const summary =
    typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : "已完成整理";

  return { memory: obj.memory, summary };
}

async function readTextOrEmpty(path: string): Promise<string> {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: string }).code === "ENOENT"
    ) {
      return "";
    }
    throw err;
  }
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(join(filePath, ".."), { recursive: true });
  const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, content, "utf8");
  await rename(tmpPath, filePath);
}
