import { isAbsolute, relative, resolve } from "node:path";
import type { Tool as ToolDefinition } from "@realloon/ai";
import type { StoredToolResultOutput } from "../session/types.ts";

export type { ToolDefinition };
export type ToolOutput = StoredToolResultOutput;
export interface ToolCall { callId: string; name: string; arguments: string; }

export function resolveToolPath(pathText: string, workspace: string, toolName: string): string {
  if (!pathText.trim()) throw new Error(`${toolName} path must not be empty`);
  return isAbsolute(pathText) ? resolve(pathText) : resolve(resolve(workspace), pathText);
}

export function displayToolPath(fullPath: string, workspace: string): string {
  const rel = relative(resolve(workspace), fullPath);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : fullPath;
}

export function parseObject(argumentsJson: string, toolName: string, allowed?: readonly string[]): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch (err) {
    throw new Error(`${toolName} arguments are invalid JSON`, { cause: err });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${toolName} arguments must be an object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (allowed) {
    const allowedSet = new Set(allowed);
    for (const key of Object.keys(obj)) {
      if (!allowedSet.has(key)) throw new Error(`${toolName} does not support argument '${key}'`);
    }
  }
  return obj;
}

export function requiredString(obj: Record<string, unknown>, toolName: string, name: string): string {
  if (!(name in obj)) throw new Error(`${toolName} requires string field '${name}'`);
  if (typeof obj[name] !== "string") throw new Error(`${toolName} field '${name}' must be a string`);
  return obj[name];
}

export function optionalPositiveInteger(
  obj: Record<string, unknown>,
  toolName: string,
  name: string,
  defaultValue: number,
  maximum?: number,
): number {
  const value = obj[name];
  if (value === undefined) return defaultValue;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`${toolName} field '${name}' must be a positive integer`);
  }
  if (maximum !== undefined && value > maximum) {
    throw new Error(`${toolName} field '${name}' must be at most ${maximum}`);
  }
  return value;
}
