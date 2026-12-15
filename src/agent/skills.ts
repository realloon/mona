import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { isEnoent, readTextOrNull } from "../fs.ts";

export interface Skill { name: string; description: string; content: string; directory: string; }

const stripQuotes = (v: string) =>
  v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'"))) ? v.slice(1, -1) : v;

export function parseSkillContent(text: string, directory: string, defaultName: string): Skill | null {
  if (!defaultName.trim()) return null;
  if (!text.trimStart().startsWith("---")) {
    return { name: defaultName, description: "", content: text.trim(), directory };
  }

  const lines = text.split(/\r\n|\r|\n/);
  const first = lines.findIndex((l) => l.trim() === "---");
  const second = first >= 0 ? lines.findIndex((l, idx) => idx > first && l.trim() === "---") : -1;
  if (first < 0 || second <= first) {
    return { name: defaultName, description: "", content: text.trim(), directory };
  }

  let explicitName: string | undefined;
  let description = "";
  for (let i = first + 1; i < second; ) {
    const line = lines[i++]!;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    if (key === "name") {
      explicitName = stripQuotes(val);
    } else if (key === "description") {
      if (val === ">" || val === "|" || val === "") {
        const block: string[] = [];
        while (i < second && (!lines[i]!.length || /^\s/.test(lines[i]!))) block.push(lines[i++]!.trim());
        description = block.join(val === "|" ? "\n" : " ").trim();
      } else {
        description = stripQuotes(val);
      }
    }
  }
  if (explicitName !== undefined && !explicitName.trim()) return null;

  return { name: explicitName ?? defaultName, description, content: lines.slice(second + 1).join("\n").trim(), directory };
}

export async function listSkills(monaHome: string): Promise<Skill[]> {
  const root = join(monaHome, "skills");
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (isEnoent(err)) return [];
    throw err;
  }

  const byKey = new Map<string, Skill>();
  for (const entry of entries.filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.name.trim()) continue;
    const dir = join(root, entry.name);
    const raw = await readTextOrNull(join(dir, "SKILL.md"));
    const skill = raw !== null ? parseSkillContent(raw, dir, entry.name) : null;
    if (skill && !byKey.has(skill.name.toLowerCase())) byKey.set(skill.name.toLowerCase(), skill);
  }

  return Array.from(byKey.values()).sort(
    (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name),
  );
}
