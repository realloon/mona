import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listSkills, parseSkillContent } from "../src/agent/skills.ts";
import { executeToolCall } from "../src/tools/index.ts";

const tempDirs: string[] = [];

async function makeTempHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mona-skills-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("skills", () => {
  test("parses frontmatter name, single-line and multiline descriptions, and plain markdown fallback", () => {
    const folded = parseSkillContent(
      [
        "---",
        "name: daily-brief",
        "description: >",
        "  Summarize daily weather",
        "  and top news.",
        "---",
        "Step 1: Check weather.",
      ].join("\n"),
      "/tmp/skills/daily-brief",
      "fallback",
    );
    expect(folded).toEqual({
      name: "daily-brief",
      description: "Summarize daily weather and top news.",
      content: "Step 1: Check weather.",
      directory: "/tmp/skills/daily-brief",
    });

    const literal = parseSkillContent(
      ["---", 'name: "notes"', "description: |", "  Line 1", "  Line 2", "---", "Body"].join("\n"),
      "/tmp/skills/notes",
      "notes",
    );
    expect(literal?.name).toBe("notes");
    expect(literal?.description).toBe("Line 1\nLine 2");

    const plain = parseSkillContent("# Just markdown\nDo X.", "/tmp/skills/plain", "plain");
    expect(plain).toEqual({
      name: "plain",
      description: "",
      content: "# Just markdown\nDo X.",
      directory: "/tmp/skills/plain",
    });

    const emptyExplicitName = parseSkillContent(
      "---\nname:   \ndescription: bad\n---\nBody",
      "/tmp/skills/bad",
      "bad",
    );
    expect(emptyExplicitName).toBeNull();
  });

  test("listSkills scans ~/.mona/skills/*/SKILL.md and sorts deterministically", async () => {
    const home = await makeTempHome();
    expect(await listSkills(home)).toEqual([]);

    await mkdir(join(home, "skills", "zeta"), { recursive: true });
    await writeFile(
      join(home, "skills", "zeta", "SKILL.md"),
      "---\nname: zeta\ndescription: Last skill\n---\nZeta body",
      "utf8",
    );

    await mkdir(join(home, "skills", "alpha"), { recursive: true });
    await writeFile(
      join(home, "skills", "alpha", "SKILL.md"),
      "---\ndescription: First skill\n---\nAlpha body",
      "utf8",
    );

    // Directory without SKILL.md is ignored
    await mkdir(join(home, "skills", "empty-dir"), { recursive: true });

    const skills = await listSkills(home);
    expect(skills.map((s) => s.name)).toEqual(["alpha", "zeta"]);
    expect(skills[0]!.description).toBe("First skill");
    expect(skills[1]!.content).toBe("Zeta body");
  });

  test("skill tool loads matching skill case-insensitively and returns error when missing", async () => {
    const home = await makeTempHome();
    const skillDir = join(home, "skills", "tea-timer");
    await mkdir(skillDir, { recursive: true });
    await writeFile(
      join(skillDir, "SKILL.md"),
      "---\nname: tea-timer\ndescription: Brew tea\n---\nSteep for 3 minutes.",
      "utf8",
    );

    const skills = await listSkills(home);

    const loaded = await executeToolCall(
      { callId: "sk1", name: "skill", arguments: JSON.stringify({ name: "TEA-TIMER" }) },
      home,
      { skills },
    );
    expect(loaded).toContain('<skill_content name="tea-timer">');
    expect(loaded).toContain("Steep for 3 minutes.");
    expect(loaded).toContain(`Base directory for this skill: ${skillDir}`);

    const missing = await executeToolCall(
      { callId: "sk2", name: "skill", arguments: JSON.stringify({ name: "nope" }) },
      home,
      { skills },
    );
    expect(missing).toBe("error: skill 'nope' not found");
  });
});
