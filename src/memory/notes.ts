import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface DailyNote {
  filename: string;
  path: string;
  content: string;
  hash: string;
}

export interface ConsolidationState {
  version: 1;
  lastConsolidatedAt?: string;
  files: Record<string, string>;
}

const NOTES_DIRNAME = "notes";
const STATE_FILENAME = ".consolidation.json";

export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export async function readConsolidationState(monaHome: string): Promise<ConsolidationState> {
  const statePath = join(monaHome, NOTES_DIRNAME, STATE_FILENAME);
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ConsolidationState>;
    if (parsed && typeof parsed.files === "object" && parsed.files !== null) {
      return {
        version: 1,
        ...(typeof parsed.lastConsolidatedAt === "string"
          ? { lastConsolidatedAt: parsed.lastConsolidatedAt }
          : {}),
        files: parsed.files,
      };
    }
    return { version: 1, files: {} };
  } catch (err) {
    if (isNotFoundError(err)) {
      return { version: 1, files: {} };
    }
    throw err;
  }
}

export async function listUnconsolidatedNotes(monaHome: string): Promise<DailyNote[]> {
  const notesDir = join(monaHome, NOTES_DIRNAME);

  let entries;
  try {
    entries = await readdir(notesDir, { withFileTypes: true });
  } catch (err) {
    if (isNotFoundError(err)) {
      return [];
    }
    throw err;
  }

  const state = await readConsolidationState(monaHome);
  const mdFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const unconsolidated: DailyNote[] = [];

  for (const filename of mdFiles) {
    const filePath = join(notesDir, filename);
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      continue;
    }

    const content = raw.trim();
    if (!content) continue;

    const hash = hashContent(content);
    if (state.files[filename] === hash) {
      continue;
    }

    unconsolidated.push({ filename, path: filePath, content, hash });
  }

  return unconsolidated;
}

export async function markNotesConsolidated(
  monaHome: string,
  notes: readonly DailyNote[],
  consolidatedAt: Date = new Date(),
): Promise<void> {
  const notesDir = join(monaHome, NOTES_DIRNAME);
  await mkdir(notesDir, { recursive: true });

  const state = await readConsolidationState(monaHome);
  const nextFiles = { ...state.files };
  for (const note of notes) {
    nextFiles[note.filename] = note.hash;
  }

  const nextState: ConsolidationState = {
    version: 1,
    lastConsolidatedAt: consolidatedAt.toISOString(),
    files: nextFiles,
  };

  const statePath = join(notesDir, STATE_FILENAME);
  const tmpPath = `${statePath}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, JSON.stringify(nextState, null, 2) + "\n", "utf8");
  await rename(tmpPath, statePath);
}

function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "ENOENT"
  );
}
