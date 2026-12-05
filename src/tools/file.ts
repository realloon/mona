import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve } from "node:path";
import {
  optionalPositiveInteger,
  parseObject,
  rejectUnknownProperties,
  requiredString,
} from "./args.ts";
import { detectImageFormat, formatBytes } from "./image.ts";
import type { FunctionToolDefinition, ToolCall, ToolOutput } from "./types.ts";

const READ_NAME = "read";
const WRITE_NAME = "write";
const PATCH_NAME = "patch";

const MAX_READ_LINES = 2_000;
const MAX_READ_LINE_LENGTH = 2_000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_READ_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_WRITE_BYTES = 4 * 1024 * 1024;
const VISION_IMAGE_EXTS = new Set(["png", "jpg", "gif", "webp"]);

export interface FileToolContext {
  uploadImage?: (params: {
    data: Uint8Array;
    filename: string;
    contentType: string;
  }) => Promise<string>;
}

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

let mutationChain: Promise<void> = Promise.resolve();

async function withMutationLock<T>(fn: () => Promise<T>): Promise<T> {
  const previous = mutationChain;
  let release!: () => void;
  mutationChain = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });

  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

const PATCH_DESCRIPTION = [
  "Apply a patch. The patch language:",
  "",
  "*** Begin Patch",
  "*** Add File: <path>        followed by one + line per line of the new file",
  "*** Update File: <path>     followed by one or more hunks",
  "@@ <anchor>                 optional; edits the first block found after this line",
  " <context line>             an unchanged line",
  "-<removed line>",
  "+<added line>",
  "*** Delete File: <path>",
  "*** End Patch",
  "",
  "`@@` searches forward for its anchor and is not itself part of the change. Lines are matched exactly, including indentation and blank lines. `*** End of File` on a hunk asserts that hunk ends at the end of the file. Every added line starts with `+`, including the first. There is no rename hunk; add and delete instead. The whole patch is validated before anything is written, and a path may appear only once.",
].join("\n");

export const fileToolDefinitions: readonly FunctionToolDefinition[] = [
  {
    type: "function",
    name: READ_NAME,
    description:
      "Read a text file or local image (png/jpg/gif/webp). Text files return numbered lines and report [truncated; next offset: N] when truncated; images are loaded directly for visual inspection.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path." },
        offset: {
          type: "integer",
          minimum: 1,
          description: "1-based first line to return. Defaults to 1.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_READ_LINES,
          description: `Maximum number of lines to return. Defaults to ${MAX_READ_LINES}.`,
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: WRITE_NAME,
    description: "Write a file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path." },
        content: { type: "string", description: "The complete file content." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: PATCH_NAME,
    description: PATCH_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        patchText: {
          type: "string",
          description: "A patch containing add, update, or delete file operations.",
        },
      },
      required: ["patchText"],
      additionalProperties: false,
    },
  },
];

export async function executeFileTool(
  call: ToolCall,
  workspace: string,
  context?: FileToolContext,
): Promise<ToolOutput> {
  switch (call.name) {
    case READ_NAME:
      return readFileOrImage(call.arguments, workspace, context);
    case WRITE_NAME:
      return writeTextFile(call.arguments, workspace);
    case PATCH_NAME:
      return applyPatch(call.arguments, workspace);
    default:
      throw new Error(`Unknown tool: ${call.name}`);
  }
}

async function readFileOrImage(
  argumentsJson: string,
  workspace: string,
  context?: FileToolContext,
): Promise<ToolOutput> {
  const root = parseObject(argumentsJson, READ_NAME);
  rejectUnknownProperties(root, READ_NAME, ["path", "offset", "limit"]);
  const pathText = requiredString(root, READ_NAME, "path");
  const offset = optionalPositiveInteger(root, READ_NAME, "offset", 1);
  const limit = optionalPositiveInteger(root, READ_NAME, "limit", MAX_READ_LINES, MAX_READ_LINES);
  const fullPath = resolvePath(pathText, workspace, READ_NAME);

  await ensureRegularFile(fullPath, READ_NAME);
  const rawBytes = await readFile(fullPath);

  const detectedImage = detectImageFormat(rawBytes);
  if (detectedImage && VISION_IMAGE_EXTS.has(detectedImage.ext)) {
    if (!context?.uploadImage) {
      throw new Error(`${READ_NAME} image inspection is unavailable in this environment`);
    }
    if (rawBytes.byteLength > MAX_READ_IMAGE_BYTES) {
      throw new Error(`${READ_NAME} image exceeds 64 MiB limit (${rawBytes.byteLength} bytes)`);
    }
    const rawName = basename(fullPath);
    const filename = extname(rawName) ? rawName : `${rawName}.${detectedImage.ext}`;
    const fileId = await context.uploadImage({
      data: rawBytes,
      filename,
      contentType: detectedImage.mime,
    });
    return [
      {
        type: "input_text",
        text: `Image file: ${displayPath(fullPath, workspace)} (${detectedImage.mime}, ${formatBytes(rawBytes.byteLength)})`,
      },
      {
        type: "input_image",
        file_id: fileId,
      },
    ];
  }

  if (rawBytes.includes(0)) {
    throw new Error(`${READ_NAME} cannot read binary file: ${fullPath}`);
  }

  const hasBom =
    rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf;
  const decoded = strictUtf8Decoder.decode(hasBom ? rawBytes.subarray(3) : rawBytes);
  const lines = splitLines(decoded);

  if (lines.length === 0) {
    if (offset > 1) {
      throw new Error(`offset is beyond the end of file: ${offset}`);
    }
    return "[empty file]";
  }

  if (offset > lines.length) {
    throw new Error(`offset is beyond the end of file: ${offset}`);
  }

  const outputLines: string[] = [];
  let outputBytes = 0;
  let nextOffset = 0;

  for (let i = offset - 1; i < lines.length && outputLines.length < limit; i++) {
    const lineNumber = i + 1;
    const rendered = `${lineNumber}: ${formatLine(lines[i]!)}`;
    const byteCount = Buffer.byteLength(rendered, "utf8");
    const separatorBytes = outputLines.length === 0 ? 0 : 1;

    if (outputBytes + separatorBytes + byteCount > MAX_READ_BYTES) {
      nextOffset = lineNumber;
      break;
    }

    outputLines.push(rendered);
    outputBytes += separatorBytes + byteCount;
  }

  if (nextOffset === 0 && offset - 1 + outputLines.length < lines.length) {
    nextOffset = offset + outputLines.length;
  }

  const result = outputLines.length === 0 ? "[empty file]" : outputLines.join("\n");
  return nextOffset === 0 ? result : `${result}\n[truncated; next offset: ${nextOffset}]`;
}

async function writeTextFile(argumentsJson: string, workspace: string): Promise<string> {
  const root = parseObject(argumentsJson, WRITE_NAME);
  rejectUnknownProperties(root, WRITE_NAME, ["path", "content"]);
  const pathText = requiredString(root, WRITE_NAME, "path");
  const content = requiredString(root, WRITE_NAME, "content");
  const fullPath = resolvePath(pathText, workspace, WRITE_NAME);

  return withMutationLock(async () => {
    const info = await statOrNull(fullPath);
    if (info?.isDirectory()) {
      throw new Error(`path is a directory: ${pathText}`);
    }

    const existed = info !== null;
    const bom = existed && (await hasUtf8Bom(fullPath));
    await writeTextAtomic(fullPath, content, bom);
    return `${existed ? "Updated" : "Created"} ${displayPath(fullPath, workspace)}`;
  });
}

type PatchOperation =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; hunks: PatchHunk[] };

interface PatchHunk {
  context: string | null;
  oldLines: string[];
  newLines: string[];
  endOfFile: boolean;
}

type PendingChange =
  | { kind: "delete"; path: string }
  | { kind: "write"; path: string; content: string; bom: boolean };

interface TextFileData {
  text: string;
  bom: boolean;
  newline: "\r\n" | "\n";
}

async function applyPatch(argumentsJson: string, workspace: string): Promise<string> {
  const root = parseObject(argumentsJson, PATCH_NAME);
  rejectUnknownProperties(root, PATCH_NAME, ["patchText"]);
  const operations = parsePatch(requiredString(root, PATCH_NAME, "patchText"));

  return withMutationLock(async () => {
    const changes: PendingChange[] = [];
    const seenPaths = new Set<string>();

    for (const op of operations) {
      const fullPath = resolvePath(op.path, workspace, PATCH_NAME);
      if (seenPaths.has(fullPath)) {
        throw new Error(`patch contains the same path more than once: ${op.path}`);
      }
      seenPaths.add(fullPath);

      if (op.kind === "add") {
        const info = await statOrNull(fullPath);
        if (info !== null) {
          throw new Error(`cannot add an existing path: ${op.path}`);
        }
        validateTextSize(op.content);
        changes.push({ kind: "write", path: fullPath, content: op.content, bom: false });
      } else if (op.kind === "delete") {
        await ensureRegularFile(fullPath, PATCH_NAME);
        changes.push({ kind: "delete", path: fullPath });
      } else {
        await ensureRegularFile(fullPath, PATCH_NAME);
        const source = await readFullText(fullPath);
        const updated = applyUpdate(source, op.hunks, op.path);
        validateTextSize(updated);
        changes.push({ kind: "write", path: fullPath, content: updated, bom: source.bom });
      }
    }

    for (const change of changes) {
      if (change.kind === "delete") {
        await unlink(change.path);
      } else {
        await writeTextAtomic(change.path, change.content, change.bom);
      }
    }

    return changes.length === 1
      ? `Applied patch to ${displayPath(changes[0]!.path, workspace)}`
      : `Applied patch to ${changes.length} files`;
  });
}

function parsePatch(patchText: string): PatchOperation[] {
  const lines = normalizeLineEndings(patchText).split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  if (lines.length < 2 || lines[0] !== "*** Begin Patch" || lines[lines.length - 1] !== "*** End Patch") {
    throw new Error("patch must start with '*** Begin Patch' and end with '*** End Patch'");
  }

  const operations: PatchOperation[] = [];
  const end = lines.length - 1;
  let index = 1;

  while (index < end) {
    const line = lines[index]!;

    if (line.startsWith("*** Add File:")) {
      const path = patchPath(line, "*** Add File:");
      index += 1;
      const content: string[] = [];
      while (index < end && !lines[index]!.startsWith("***")) {
        const current = lines[index]!;
        if (!current.startsWith("+")) {
          throw new Error(`invalid add line for ${path}: ${current}`);
        }
        content.push(current.slice(1));
        index += 1;
      }

      if (content.length === 0) {
        throw new Error(`add operation has no content: ${path}`);
      }

      operations.push({ kind: "add", path, content: `${content.join("\n")}\n` });
      continue;
    }

    if (line.startsWith("*** Delete File:")) {
      operations.push({ kind: "delete", path: patchPath(line, "*** Delete File:") });
      index += 1;
      continue;
    }

    if (!line.startsWith("*** Update File:")) {
      throw new Error(`invalid patch line: ${line}`);
    }

    const updatePath = patchPath(line, "*** Update File:");
    index += 1;
    const hunks: PatchHunk[] = [];

    while (index < end && lines[index]!.startsWith("@@")) {
      const header = lines[index]!;
      const context = header.length === 2 ? null : header.slice(2).trim();
      index += 1;

      const oldLines: string[] = [];
      const newLines: string[] = [];
      let endOfFile = false;

      while (index < end) {
        const current = lines[index]!;
        if (current.startsWith("@@")) break;
        if (current === "*** End of File") {
          endOfFile = true;
          index += 1;
          break;
        }
        if (current.startsWith("***")) break;

        if (current.length === 0 || current[0] === " ") {
          const value = current.length === 0 ? "" : current.slice(1);
          oldLines.push(value);
          newLines.push(value);
        } else if (current[0] === "-") {
          oldLines.push(current.slice(1));
        } else if (current[0] === "+") {
          newLines.push(current.slice(1));
        } else {
          throw new Error(`invalid update line for ${updatePath}: ${current}`);
        }

        index += 1;
      }

      if (oldLines.length === 0 && newLines.length === 0) {
        throw new Error(`update hunk is empty: ${updatePath}`);
      }

      hunks.push({ context, oldLines, newLines, endOfFile });
    }

    if (hunks.length === 0) {
      throw new Error(`update operation has no hunks: ${updatePath}`);
    }

    operations.push({ kind: "update", path: updatePath, hunks });
  }

  return operations;
}

function applyUpdate(source: TextFileData, hunks: readonly PatchHunk[], fileDisplay: string): string {
  const lines = splitLines(source.text);
  let cursor = 0;

  for (const hunk of hunks) {
    if (hunk.context !== null) {
      const contextIndex = findSequence(lines, [hunk.context], cursor);
      if (contextIndex < 0) {
        throw new Error(`failed to find context '${hunk.context}' in ${fileDisplay}`);
      }
      cursor = contextIndex + 1;
    }

    const start =
      hunk.oldLines.length === 0
        ? hunk.context === null
          ? lines.length
          : cursor
        : findSequence(lines, hunk.oldLines, cursor);

    if (start < 0) {
      throw new Error(
        `failed to find expected lines in ${fileDisplay}:\n${hunk.oldLines.join("\n")}`,
      );
    }

    if (hunk.endOfFile && start + hunk.oldLines.length !== lines.length) {
      throw new Error(`expected the patch hunk to end at the end of ${fileDisplay}`);
    }

    lines.splice(start, hunk.oldLines.length, ...hunk.newLines);
    cursor = start + hunk.newLines.length;
  }

  let content = lines.join("\n");
  if (source.text.endsWith("\n") && lines.length > 0) {
    content += "\n";
  }

  return source.newline === "\r\n" ? content.replaceAll("\n", "\r\n") : content;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const lines = normalizeLineEndings(text).split("\n");
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function findSequence(lines: readonly string[], sequence: readonly string[], start: number): number {
  if (sequence.length === 0) return -1;

  for (let i = Math.max(0, start); i + sequence.length <= lines.length; i++) {
    let matches = true;
    for (let offset = 0; offset < sequence.length; offset++) {
      if (lines[i + offset] !== sequence[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) return i;
  }

  return -1;
}

function patchPath(line: string, marker: string): string {
  const path = line.slice(marker.length).trim();
  if (!path) {
    throw new Error(`patch path is empty after '${marker}'`);
  }
  return path;
}

function formatLine(line: string): string {
  if (line.length <= MAX_READ_LINE_LENGTH) {
    return line;
  }

  let length = MAX_READ_LINE_LENGTH;
  const lastCodeUnit = line.charCodeAt(length - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    length -= 1;
  }

  return `${line.slice(0, length)}... [line truncated]`;
}

function resolvePath(pathText: string, workspace: string, toolName: string): string {
  if (!pathText.trim()) {
    throw new Error(`${toolName} path must not be empty`);
  }

  const root = resolve(workspace);
  return isAbsolute(pathText) ? resolve(pathText) : resolve(root, pathText);
}

function displayPath(fullPath: string, workspace: string): string {
  const rel = relative(resolve(workspace), fullPath);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return rel;
  }
  return fullPath;
}

async function statOrNull(path: string) {
  try {
    return await stat(path);
  } catch (err) {
    if (typeof err === "object" && err !== null && "code" in err && (err as { code?: string }).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

async function ensureRegularFile(path: string, toolName: string): Promise<void> {
  const info = await statOrNull(path);
  if (!info) {
    throw new Error(`${toolName} file does not exist: ${path}`);
  }
  if (info.isDirectory()) {
    throw new Error(`${toolName} path is a directory: ${path}`);
  }
}

async function readFullText(path: string): Promise<TextFileData> {
  const rawBytes = await readFile(path);
  if (rawBytes.includes(0)) {
    throw new Error(`file is binary: ${path}`);
  }

  const bom =
    rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf;
  const text = strictUtf8Decoder.decode(bom ? rawBytes.subarray(3) : rawBytes);
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  return { text, bom, newline };
}

async function hasUtf8Bom(path: string): Promise<boolean> {
  const rawBytes = await readFile(path);
  return rawBytes.length >= 3 && rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf;
}

async function writeTextAtomic(path: string, content: string, preserveBom: boolean): Promise<void> {
  validateTextSize(content);

  const output = preserveBom && !content.startsWith("\uFEFF") ? `\uFEFF${content}` : content;
  const tmpPath = `${path}.${randomBytes(8).toString("hex")}.tmp`;

  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(tmpPath, output, "utf8");
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

function validateTextSize(content: string): void {
  if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
    throw new Error(`content exceeds the ${MAX_WRITE_BYTES / 1024 / 1024} MiB limit`);
  }
}

function normalizeLineEndings(text: string): string {
  return text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
}
