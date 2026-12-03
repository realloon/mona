import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const MONA_FILENAME = "MONA.md";
const MEMORY_FILENAME = "MEMORY.md";

export const DEFAULT_INSTRUCTIONS = readFileSync(
  new URL("./prompt.md", import.meta.url),
  "utf8",
).trim();

export async function buildInstructions(
  monaHome: string,
  baseInstructions: string = DEFAULT_INSTRUCTIONS,
): Promise<string> {
  const blocks: string[] = [baseInstructions.trimEnd()];

  const monaBlock = await loadReminderBlock(
    monaHome,
    MONA_FILENAME,
    "User-maintained instructions from `~/.mona/MONA.md`. Follow them as the authoritative settings for this Mona instance. Do not modify this file unless the user explicitly asks you to.",
  );
  if (monaBlock) {
    blocks.push(monaBlock);
  }

  const memoryBlock = await loadReminderBlock(
    monaHome,
    MEMORY_FILENAME,
    "Self-maintained long-term memory from `~/.mona/MEMORY.md`. You may update this file with `write` or `patch` as you learn durable facts worth remembering across sessions.",
  );
  if (memoryBlock) {
    blocks.push(memoryBlock);
  }

  return blocks.join("\n\n");
}

async function loadReminderBlock(
  monaHome: string,
  filename: string,
  preamble: string,
): Promise<string | null> {
  const filePath = join(monaHome, filename);

  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (err) {
    if (isNotFoundError(err)) {
      return null;
    }
    throw err;
  }

  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  const sanitized = trimmed.replaceAll(/<\/system-reminder>/gi, "&lt;/system-reminder&gt;");
  return [
    "<system-reminder>",
    preamble,
    "",
    `Contents of ~/.mona/${filename}:`,
    "",
    sanitized,
    "</system-reminder>",
  ].join("\n");
}

function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "ENOENT"
  );
}
