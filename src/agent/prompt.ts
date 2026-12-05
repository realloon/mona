import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { listUnconsolidatedNotes, type DailyNote } from "../memory/notes.ts";
import type { Skill } from "./skills.ts";

const MONA_FILENAME = "MONA.md";
const MEMORY_FILENAME = "MEMORY.md";

export const DEFAULT_INSTRUCTIONS = readFileSync(
  new URL("./prompt.md", import.meta.url),
  "utf8",
).trim();

export interface BuildInstructionsOptions {
  baseInstructions?: string;
  skills?: readonly Skill[];
}

export async function buildInstructions(
  monaHome: string,
  options: BuildInstructionsOptions = {},
): Promise<string> {
  const baseInstructions = options.baseInstructions ?? DEFAULT_INSTRUCTIONS;
  const blocks: string[] = [baseInstructions.trimEnd()];

  const monaBlock = await loadReminderBlock(
    monaHome,
    MONA_FILENAME,
    "User-maintained instructions from `~/.mona/MONA.md`. Follow them as the authoritative settings for this Mona instance. Do not modify this file unless the user explicitly asks you to.",
  );
  if (monaBlock) {
    blocks.push(monaBlock);
  }

  const skillsBlock = buildSkillsBlock(options.skills ?? []);
  if (skillsBlock) {
    blocks.push(skillsBlock);
  }

  const memoryBlock = await loadReminderBlock(
    monaHome,
    MEMORY_FILENAME,
    "Curated core long-term memory from `~/.mona/MEMORY.md`. Do not modify this file during ordinary conversation unless the user explicitly asks you to; record ongoing notes in `~/.mona/notes/YYYY-MM-DD.md` instead.",
  );
  if (memoryBlock) {
    blocks.push(memoryBlock);
  }

  const unconsolidatedNotes = await listUnconsolidatedNotes(monaHome);
  const notesBlock = buildUnconsolidatedNotesBlock(unconsolidatedNotes);
  if (notesBlock) {
    blocks.push(notesBlock);
  }

  return blocks.join("\n\n");
}

function buildSkillsBlock(skills: readonly Skill[]): string | null {
  if (skills.length === 0) {
    return null;
  }

  const lines: string[] = [
    "<system-reminder>",
    "Load skills via the `skill` tool when relevant to your task:",
    "",
    "<available_skills>",
  ];

  for (const skill of skills) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    if (skill.description.trim()) {
      lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    }
    lines.push("  </skill>");
  }

  lines.push("</available_skills>");
  lines.push("</system-reminder>");
  return lines.join("\n");
}

function buildUnconsolidatedNotesBlock(notes: readonly DailyNote[]): string | null {
  if (notes.length === 0) {
    return null;
  }

  const sections = notes.map((note) => {
    const sanitized = note.content.replaceAll(/<\/system-reminder>/gi, "&lt;/system-reminder&gt;");
    return `## ~/.mona/notes/${note.filename}\n\n${sanitized}`;
  });

  return [
    "<system-reminder>",
    "Recent unconsolidated daily notes from `~/.mona/notes/`. These are dated snapshots not yet folded into `MEMORY.md`.",
    "",
    sections.join("\n\n"),
    "</system-reminder>",
  ].join("\n");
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

function escapeXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "ENOENT"
  );
}
