import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { isEnoent, readJsonOrDefault, readTextOrNull, writeAtomic } from "../fs.ts";

export interface DailyNote { filename: string; path: string; content: string; hash: string; }
export interface ConsolidationState { version: 1; lastConsolidatedAt?: string; files: Record<string, string>; }

const statePathOf = (monaHome: string) => join(monaHome, "notes", ".consolidation.json");

export const hashContent = (content: string): string =>
  createHash("sha256").update(content, "utf8").digest("hex");

export async function readConsolidationState(monaHome: string): Promise<ConsolidationState> {
  const parsed = await readJsonOrDefault<Partial<ConsolidationState>>(statePathOf(monaHome), {});
  return {
    version: 1,
    ...(typeof parsed.lastConsolidatedAt === "string" ? { lastConsolidatedAt: parsed.lastConsolidatedAt } : {}),
    files: parsed.files && typeof parsed.files === "object" ? parsed.files : {},
  };
}

export async function listUnconsolidatedNotes(monaHome: string): Promise<DailyNote[]> {
  const notesDir = join(monaHome, "notes");
  let entries;
  try {
    entries = await readdir(notesDir, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }

  const state = await readConsolidationState(monaHome);
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  const unconsolidated: DailyNote[] = [];
  for (const filename of files) {
    const filePath = join(notesDir, filename);
    const content = (await readTextOrNull(filePath))?.trim();
    if (!content) continue;
    const hash = hashContent(content);
    if (state.files[filename] !== hash) unconsolidated.push({ filename, path: filePath, content, hash });
  }
  return unconsolidated;
}

export async function markNotesConsolidated(
  monaHome: string,
  notes: readonly DailyNote[],
  consolidatedAt: Date = new Date(),
): Promise<void> {
  const state = await readConsolidationState(monaHome);
  const files = { ...state.files };
  for (const note of notes) files[note.filename] = note.hash;
  const next: ConsolidationState = { version: 1, lastConsolidatedAt: consolidatedAt.toISOString(), files };
  await writeAtomic(statePathOf(monaHome), `${JSON.stringify(next, null, 2)}\n`);
}
