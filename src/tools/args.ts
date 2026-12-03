export function parseObject(argumentsJson: string, toolName: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch (err) {
    throw new Error(`${toolName} arguments are invalid JSON`, { cause: err });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${toolName} arguments must be an object`);
  }

  return parsed as Record<string, unknown>;
}

export function rejectUnknownProperties(
  obj: Record<string, unknown>,
  toolName: string,
  allowed: readonly string[],
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new Error(`${toolName} does not support argument '${key}'`);
    }
  }
}

export function requiredString(
  obj: Record<string, unknown>,
  toolName: string,
  name: string,
): string {
  if (!(name in obj)) {
    throw new Error(`${toolName} requires string field '${name}'`);
  }

  const value = obj[name];
  if (typeof value !== "string") {
    throw new Error(`${toolName} field '${name}' must be a string`);
  }

  return value;
}

export function optionalPositiveInteger(
  obj: Record<string, unknown>,
  toolName: string,
  name: string,
  defaultValue: number,
  maximum?: number,
): number {
  if (!(name in obj) || obj[name] === undefined) {
    return defaultValue;
  }

  const value = obj[name];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new Error(`${toolName} field '${name}' must be a positive integer`);
  }

  if (maximum !== undefined && value > maximum) {
    throw new Error(`${toolName} field '${name}' must be at most ${maximum}`);
  }

  return value;
}
