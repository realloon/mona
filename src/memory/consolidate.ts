import { readFileSync } from "node:fs";
import { join } from "node:path";
import { generateText, type LanguageModel } from "../ai/index.ts";
import { readTextOrNull, writeAtomic } from "../fs.ts";
import type { QQGatewayLogger } from "../qq/gateway.ts";
import { formatLocalDate } from "../schedule/cron.ts";
import { DEFAULT_MONA_HOME } from "../session/store.ts";
import { listUnconsolidatedNotes, markNotesConsolidated } from "./notes.ts";

export interface ConsolidateMemoryOptions {
  model: LanguageModel;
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

export const CONSOLIDATION_INSTRUCTIONS = readFileSync(new URL("./prompt.md", import.meta.url), "utf8").trim();

export async function consolidateMemory(options: ConsolidateMemoryOptions): Promise<ConsolidationResult> {
  const { model, monaHome = DEFAULT_MONA_HOME, logger, now = () => new Date() } = options;
  const unconsolidated = await listUnconsolidatedNotes(monaHome);
  if (unconsolidated.length === 0) {
    logger.info("[memory] No unconsolidated notes found; skipping consolidation.");
    return { status: "skipped", processedFiles: [], changed: false, summary: "没有待整理的笔记" };
  }

  const memoryPath = join(monaHome, "MEMORY.md");
  const existingMemory = (await readTextOrNull(memoryPath))?.trim() ?? "";
  const currentDate = now();
  const notesBlock = unconsolidated.map((n) => `## ${n.filename}\n\n${n.content}`).join("\n\n---\n\n");
  const prompt = [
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

  logger.info(`[memory] Consolidating ${unconsolidated.length} note file(s) with ${model.provider}/${model.modelId}: ${unconsolidated.map((n) => n.filename).join(", ")}`);
  const response = await generateText({ model, system: CONSOLIDATION_INSTRUCTIONS, prompt, tools: [] });
  const parsed = parseConsolidationOutput(response.text);
  const nextMemory = parsed.memory.trim();
  const changed = nextMemory !== existingMemory;

  if (changed) await writeAtomic(memoryPath, nextMemory ? `${nextMemory}\n` : "");
  await markNotesConsolidated(monaHome, unconsolidated, currentDate);

  const processedFiles = unconsolidated.map((n) => n.filename);
  logger.info(`[memory] Consolidation finished (files=${processedFiles.length}, changed=${changed}): ${parsed.summary}`);
  return { status: "completed", processedFiles, changed, summary: parsed.summary };
}

export function parseConsolidationOutput(rawText: string): { memory: string; summary: string } {
  const trimmed = rawText.trim();
  const unwrapped = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(unwrapped);
  } catch (err) {
    throw new Error(`Failed to parse consolidation JSON output: ${trimmed}`, { cause: err });
  }
  if (typeof parsed !== "object" || parsed === null || typeof (parsed as { memory?: unknown }).memory !== "string") {
    throw new Error(`Invalid consolidation output shape: ${trimmed}`);
  }
  const obj = parsed as { memory: string; summary?: unknown };
  return {
    memory: obj.memory,
    summary: typeof obj.summary === "string" && obj.summary.trim() ? obj.summary.trim() : "已完成整理",
  };
}
