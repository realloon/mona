import type { Skill } from "../agent/skills.ts";
import { parseObject, requiredString, type ToolCall, type ToolDefinition } from "./args.ts";

export const SKILL_TOOL_NAME = "skill";

export const skillToolDefinition: ToolDefinition = {
  name: SKILL_TOOL_NAME,
  description: "Load a specialized skill when the task at hand matches one of the available skills in the system context.",
  parameters: {
    type: "object",
    properties: { name: { type: "string", description: "The name of the skill to load from available_skills." } },
    required: ["name"],
    additionalProperties: false,
  },
};

export function executeSkillTool(call: ToolCall, skills: readonly Skill[]): string {
  const root = parseObject(call.arguments, SKILL_TOOL_NAME, ["name"]);
  const name = requiredString(root, SKILL_TOOL_NAME, "name").trim();
  if (!name) throw new Error("skill name cannot be empty");

  const skill = skills.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (!skill) throw new Error(`skill '${name}' not found`);

  return [
    `<skill_content name="${skill.name}">`,
    `# Skill: ${skill.name}`, "",
    skill.content, "",
    `Base directory for this skill: ${skill.directory}`,
    "Relative paths in this skill are relative to this base directory.",
    "</skill_content>",
  ].join("\n");
}
