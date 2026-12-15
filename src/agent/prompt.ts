import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readTextOrNull } from "../fs.ts";
import { listUnconsolidatedNotes } from "../memory/notes.ts";
import type { Skill } from "./skills.ts";

export const DEFAULT_INSTRUCTIONS = readFileSync(new URL("./prompt.md", import.meta.url), "utf8").trim();

const sanitizeReminder = (s: string) => s.replaceAll(/<\/system-reminder>/gi, "&lt;/system-reminder&gt;");
const escapeXml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
const wrapReminder = (body: string) => `<system-reminder>\n${body}\n</system-reminder>`;

async function loadFileReminder(monaHome: string, filename: string, preamble: string): Promise<string | null> {
  const trimmed = (await readTextOrNull(join(monaHome, filename)))?.trim();
  if (!trimmed) return null;
  return wrapReminder(`${preamble}\n\nContents of ~/.mona/${filename}:\n\n${sanitizeReminder(trimmed)}`);
}

export async function buildInstructions(
  monaHome: string,
  options: { baseInstructions?: string; skills?: readonly Skill[] } = {},
): Promise<string> {
  const blocks = [(options.baseInstructions ?? DEFAULT_INSTRUCTIONS).trimEnd()];

  const monaBlock = await loadFileReminder(
    monaHome,
    "MONA.md",
    "User-maintained instructions from `~/.mona/MONA.md`. Follow them as the authoritative settings for this Mona instance. Do not modify this file unless the user explicitly asks you to.",
  );
  if (monaBlock) blocks.push(monaBlock);

  const skills = options.skills ?? [];
  if (skills.length > 0) {
    const items = skills.map((s) =>
      `  <skill>\n    <name>${escapeXml(s.name)}</name>${s.description.trim() ? `\n    <description>${escapeXml(s.description)}</description>` : ""}\n  </skill>`,
    );
    blocks.push(wrapReminder(`Load skills via the \`skill\` tool when relevant to your task:\n\n<available_skills>\n${items.join("\n")}\n</available_skills>`));
  }

  const memoryBlock = await loadFileReminder(
    monaHome,
    "MEMORY.md",
    "Curated core long-term memory from `~/.mona/MEMORY.md`. Do not modify this file during ordinary conversation unless the user explicitly asks you to; record ongoing notes in `~/.mona/notes/YYYY-MM-DD.md` instead.",
  );
  if (memoryBlock) blocks.push(memoryBlock);

  const notes = await listUnconsolidatedNotes(monaHome);
  if (notes.length > 0) {
    const sections = notes.map((n) => `## ~/.mona/notes/${n.filename}\n\n${sanitizeReminder(n.content)}`).join("\n\n");
    blocks.push(wrapReminder(`Recent unconsolidated daily notes from \`~/.mona/notes/\`. These are dated snapshots not yet folded into \`MEMORY.md\`.\n\n${sections}`));
  }

  return blocks.join("\n\n");
}
