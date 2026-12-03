import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface Skill {
  name: string;
  description: string;
  content: string;
  directory: string;
}

const SKILLS_DIRNAME = "skills";
const SKILL_FILENAME = "SKILL.md";

export function parseSkillContent(
  text: string,
  directory: string,
  defaultName: string,
): Skill | null {
  if (!defaultName.trim()) {
    return null;
  }

  if (!text.trimStart().startsWith("---")) {
    return {
      name: defaultName,
      description: "",
      content: text.trim(),
      directory,
    };
  }

  const lines = text.split(/\r\n|\r|\n/);
  let firstDelimiter = -1;
  let secondDelimiter = -1;

  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() !== "---") continue;

    if (firstDelimiter < 0) {
      firstDelimiter = i;
    } else {
      secondDelimiter = i;
      break;
    }
  }

  if (firstDelimiter < 0 || secondDelimiter <= firstDelimiter) {
    return {
      name: defaultName,
      description: "",
      content: text.trim(),
      directory,
    };
  }

  let explicitName: string | undefined;
  let description = "";

  let lineIndex = firstDelimiter + 1;
  while (lineIndex < secondDelimiter) {
    const line = lines[lineIndex]!;
    lineIndex += 1;

    const colonIndex = line.indexOf(":");
    if (colonIndex <= 0) continue;

    const key = line.slice(0, colonIndex).trim().toLowerCase();
    const val = line.slice(colonIndex + 1).trim();

    if (key === "name") {
      explicitName = stripQuotes(val);
    } else if (key === "description") {
      if (val === ">" || val === "|" || val === "") {
        const blockLines: string[] = [];
        while (lineIndex < secondDelimiter) {
          const blockLine = lines[lineIndex]!;
          if (blockLine.length > 0 && !/^\s/.test(blockLine)) break;
          blockLines.push(blockLine.trim());
          lineIndex += 1;
        }
        description = blockLines.join(val === "|" ? "\n" : " ").trim();
      } else {
        description = stripQuotes(val);
      }
    }
  }

  if (explicitName !== undefined && !explicitName.trim()) {
    return null;
  }

  const content = lines.slice(secondDelimiter + 1).join("\n").trim();
  return {
    name: explicitName ?? defaultName,
    description,
    content,
    directory,
  };
}

export async function listSkills(monaHome: string): Promise<Skill[]> {
  const skillsRoot = join(monaHome, SKILLS_DIRNAME);

  let entries;
  try {
    entries = await readdir(skillsRoot, { withFileTypes: true });
  } catch (err) {
    if (isNotFoundError(err)) {
      return [];
    }
    throw err;
  }

  const byKey = new Map<string, Skill>();

  const sortedDirs = entries
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of sortedDirs) {
    const dirName = entry.name;
    if (!dirName.trim()) continue;

    const skillDir = join(skillsRoot, dirName);
    const skillPath = join(skillDir, SKILL_FILENAME);

    let raw: string;
    try {
      raw = await readFile(skillPath, "utf8");
    } catch {
      continue;
    }

    const skill = parseSkillContent(raw, skillDir, dirName);
    if (!skill) continue;

    const key = skill.name.toLowerCase();
    if (!byKey.has(key)) {
      byKey.set(key, skill);
    }
  }

  return Array.from(byKey.values()).sort((a, b) => {
    const ci = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    return ci !== 0 ? ci : a.name.localeCompare(b.name);
  });
}

function stripQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "ENOENT"
  );
}
