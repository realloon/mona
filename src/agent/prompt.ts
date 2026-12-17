import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readTextOrNull } from "../fs.ts";
import { hashContent, listUnconsolidatedNotes } from "../memory/notes.ts";
import type { Skill } from "./skills.ts";

export const DEFAULT_INSTRUCTIONS = readFileSync(new URL("./prompt.md", import.meta.url), "utf8").trim();

export type ContextChannel = "mona" | "skills" | "memory" | "notes";
export type ContextHashes = Partial<Record<ContextChannel, string>>;

const sanitizeReminder = (s: string) => s.replaceAll(/<\/system-reminder>/gi, "&lt;/system-reminder&gt;");
const escapeXml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
const wrapReminder = (body: string) => `<system-reminder>\n${body}\n</system-reminder>`;

interface ChannelSpec {
  key: ContextChannel;
  body: string;
  renderInitial: (body: string) => string;
  renderUpdate: (body: string) => string;
  emptyNotice: string;
}

const SUPERSEDE = "This supersedes any earlier snapshot in this conversation.";

export async function buildContextUpdates(
  monaHome: string,
  previousHashes: ContextHashes = {},
  options: { skills?: readonly Skill[] } = {},
): Promise<{ blocks: string[]; hashes: ContextHashes }> {
  const [monaRaw, memoryRaw, notes] = await Promise.all([
    readTextOrNull(join(monaHome, "MONA.md")),
    readTextOrNull(join(monaHome, "MEMORY.md")),
    listUnconsolidatedNotes(monaHome),
  ]);

  const skills = options.skills ?? [];
  const skillsBody = skills.length
    ? `<available_skills>\n${skills
        .map((s) => `  <skill>\n    <name>${escapeXml(s.name)}</name>${s.description.trim() ? `\n    <description>${escapeXml(s.description)}</description>` : ""}\n  </skill>`)
        .join("\n")}\n</available_skills>`
    : "";

  const notesBody = notes.length
    ? notes.map((n) => `## ~/.mona/notes/${n.filename}\n\n${sanitizeReminder(n.content)}`).join("\n\n")
    : "";

  const channels: ChannelSpec[] = [
    {
      key: "mona",
      body: monaRaw?.trim() ? sanitizeReminder(monaRaw.trim()) : "",
      renderInitial: (b) => `User-maintained instructions from \`~/.mona/MONA.md\`. Follow them as the authoritative settings for this Mona instance. Do not modify this file unless the user explicitly asks you to.\n\nContents of ~/.mona/MONA.md:\n\n${b}`,
      renderUpdate: (b) => `Updated \`~/.mona/MONA.md\`. ${SUPERSEDE}\n\nContents of ~/.mona/MONA.md:\n\n${b}`,
      emptyNotice: `\`~/.mona/MONA.md\` is now empty or removed. ${SUPERSEDE}`,
    },
    {
      key: "skills",
      body: skillsBody,
      renderInitial: (b) => `Load skills via the \`skill\` tool when relevant to your task:\n\n${b}`,
      renderUpdate: (b) => `Updated available skills (load via the \`skill\` tool when relevant). ${SUPERSEDE}\n\n${b}`,
      emptyNotice: `No skills are currently available in \`~/.mona/skills/\`. ${SUPERSEDE}`,
    },
    {
      key: "memory",
      body: memoryRaw?.trim() ? sanitizeReminder(memoryRaw.trim()) : "",
      renderInitial: (b) => `Curated core long-term memory from \`~/.mona/MEMORY.md\`. Do not modify this file during ordinary conversation unless the user explicitly asks you to; record ongoing notes in \`~/.mona/notes/YYYY-MM-DD.md\` instead.\n\nContents of ~/.mona/MEMORY.md:\n\n${b}`,
      renderUpdate: (b) => `Updated \`~/.mona/MEMORY.md\`. ${SUPERSEDE}\n\nContents of ~/.mona/MEMORY.md:\n\n${b}`,
      emptyNotice: `\`~/.mona/MEMORY.md\` is now empty or removed. ${SUPERSEDE}`,
    },
    {
      key: "notes",
      body: notesBody,
      renderInitial: (b) => `Recent unconsolidated daily notes from \`~/.mona/notes/\`. These are dated snapshots not yet folded into \`MEMORY.md\`.\n\n${b}`,
      renderUpdate: (b) => `Updated recent unconsolidated daily notes from \`~/.mona/notes/\`. ${SUPERSEDE}\n\n${b}`,
      emptyNotice: `Unconsolidated daily notes in \`~/.mona/notes/\` are now empty (consolidated or cleared). ${SUPERSEDE}`,
    },
  ];

  const blocks: string[] = [];
  const hashes: ContextHashes = {};

  for (const ch of channels) {
    const prevHash = previousHashes[ch.key] ?? "";
    const nextHash = ch.body ? hashContent(ch.body) : "";
    hashes[ch.key] = nextHash;

    if (nextHash === prevHash) continue;
    if (nextHash) {
      blocks.push(wrapReminder(prevHash ? ch.renderUpdate(ch.body) : ch.renderInitial(ch.body)));
    } else {
      blocks.push(wrapReminder(ch.emptyNotice));
    }
  }

  return { blocks, hashes };
}
