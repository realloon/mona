import { readFile, unlink } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { createMutex, statOrNull, writeAtomic } from "../fs.ts";
import { saveMediaFile } from "../session/store.ts";
import { optionalPositiveInteger, parseObject, requiredString, type ToolCall, type ToolDefinition, type ToolOutput } from "./args.ts";
import { detectImageFormat, formatBytes } from "./image.ts";

const MAX_READ_LINES = 2_000;
const MAX_READ_LINE_LENGTH = 2_000;
const MAX_READ_BYTES = 50 * 1024;
const MAX_READ_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_WRITE_BYTES = 4 * 1024 * 1024;
const VISION_IMAGE_EXTS = new Set(["png", "jpg", "gif", "webp"]);
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const withMutationLock = createMutex();

const PATCH_DESCRIPTION = [
  "Apply a patch. The patch language:", "",
  "*** Begin Patch",
  "*** Add File: <path>        followed by one + line per line of the new file",
  "*** Update File: <path>     followed by one or more hunks",
  "@@ <anchor>                 optional; edits the first block found after this line",
  " <context line>             an unchanged line",
  "-<removed line>",
  "+<added line>",
  "*** Delete File: <path>",
  "*** End Patch", "",
  "`@@` searches forward for its anchor and is not itself part of the change. Lines are matched exactly, including indentation and blank lines. `*** End of File` on a hunk asserts that hunk ends at the end of the file. Every added line starts with `+`, including the first. There is no rename hunk; add and delete instead. The whole patch is validated before anything is written, and a path may appear only once.",
].join("\n");

export const fileToolDefinitions: readonly ToolDefinition[] = [
  {
    name: "read",
    description: "Read a text file or local image (png/jpg/gif/webp). Text files return numbered lines and report [truncated; next offset: N] when truncated; images are loaded directly for visual inspection.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path." },
        offset: { type: "integer", minimum: 1, description: "1-based first line to return. Defaults to 1." },
        limit: { type: "integer", minimum: 1, maximum: MAX_READ_LINES, description: `Maximum number of lines to return. Defaults to ${MAX_READ_LINES}.` },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "write",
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
    name: "patch",
    description: PATCH_DESCRIPTION,
    parameters: {
      type: "object",
      properties: { patchText: { type: "string", description: "A patch containing add, update, or delete file operations." } },
      required: ["patchText"],
      additionalProperties: false,
    },
  },
];

export const resolveToolPath = (pathText: string, workspace: string, toolName: string): string => {
  if (!pathText.trim()) throw new Error(`${toolName} path must not be empty`);
  return isAbsolute(pathText) ? resolve(pathText) : resolve(resolve(workspace), pathText);
};

export const displayToolPath = (fullPath: string, workspace: string): string => {
  const rel = relative(resolve(workspace), fullPath);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : fullPath;
};

export async function executeFileTool(call: ToolCall, workspace: string): Promise<ToolOutput> {
  if (call.name === "read") return readFileOrImage(call.arguments, workspace);
  if (call.name === "write") return writeTextFile(call.arguments, workspace);
  if (call.name === "patch") return applyPatch(call.arguments, workspace);
  throw new Error(`Unknown tool: ${call.name}`);
}

const hasBom = (b: Uint8Array) => b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
const normalizeLF = (text: string) => text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
const splitLines = (text: string) => {
  if (!text) return [];
  const lines = normalizeLF(text).split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
};

async function ensureRegularFile(path: string, toolName: string): Promise<void> {
  const info = await statOrNull(path);
  if (!info) throw new Error(`${toolName} file does not exist: ${path}`);
  if (info.isDirectory()) throw new Error(`${toolName} path is a directory: ${path}`);
}

async function writeTextChecked(path: string, content: string, preserveBom: boolean): Promise<void> {
  if (Buffer.byteLength(content, "utf8") > MAX_WRITE_BYTES) {
    throw new Error(`content exceeds the ${MAX_WRITE_BYTES / 1024 / 1024} MiB limit`);
  }
  await writeAtomic(path, preserveBom && !content.startsWith("\uFEFF") ? `\uFEFF${content}` : content);
}

function formatLine(line: string): string {
  if (line.length <= MAX_READ_LINE_LENGTH) return line;
  let len = MAX_READ_LINE_LENGTH;
  const last = line.charCodeAt(len - 1);
  if (last >= 0xd800 && last <= 0xdbff) len -= 1;
  return `${line.slice(0, len)}... [line truncated]`;
}

async function readFileOrImage(argumentsJson: string, workspace: string): Promise<ToolOutput> {
  const root = parseObject(argumentsJson, "read", ["path", "offset", "limit"]);
  const fullPath = resolveToolPath(requiredString(root, "read", "path"), workspace, "read");
  const offset = optionalPositiveInteger(root, "read", "offset", 1);
  const limit = optionalPositiveInteger(root, "read", "limit", MAX_READ_LINES, MAX_READ_LINES);

  await ensureRegularFile(fullPath, "read");
  const rawBytes = await readFile(fullPath);

  const img = detectImageFormat(rawBytes);
  if (img && VISION_IMAGE_EXTS.has(img.ext)) {
    if (rawBytes.byteLength > MAX_READ_IMAGE_BYTES) {
      throw new Error(`read image exceeds 64 MiB limit (${rawBytes.byteLength} bytes)`);
    }
    const snapshotPath = await saveMediaFile(workspace, new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength), img.ext);
    return [
      { type: "text", text: `Image file: ${displayToolPath(fullPath, workspace)} (${img.mime}, ${formatBytes(rawBytes.byteLength)})` },
      { type: "image", path: snapshotPath, mediaType: img.mime },
    ];
  }
  if (rawBytes.includes(0)) throw new Error(`read cannot read binary file: ${fullPath}`);

  const lines = splitLines(utf8Decoder.decode(hasBom(rawBytes) ? rawBytes.subarray(3) : rawBytes));
  if (lines.length === 0) {
    if (offset > 1) throw new Error(`offset is beyond the end of file: ${offset}`);
    return "[empty file]";
  }
  if (offset > lines.length) throw new Error(`offset is beyond the end of file: ${offset}`);

  const out: string[] = [];
  let bytes = 0;
  let nextOffset = 0;
  for (let i = offset - 1; i < lines.length && out.length < limit; i++) {
    const rendered = `${i + 1}: ${formatLine(lines[i]!)}`;
    const cost = Buffer.byteLength(rendered, "utf8") + (out.length ? 1 : 0);
    if (bytes + cost > MAX_READ_BYTES) { nextOffset = i + 1; break; }
    out.push(rendered);
    bytes += cost;
  }
  if (nextOffset === 0 && offset - 1 + out.length < lines.length) nextOffset = offset + out.length;

  const result = out.length ? out.join("\n") : "[empty file]";
  return nextOffset === 0 ? result : `${result}\n[truncated; next offset: ${nextOffset}]`;
}

async function writeTextFile(argumentsJson: string, workspace: string): Promise<string> {
  const root = parseObject(argumentsJson, "write", ["path", "content"]);
  const pathText = requiredString(root, "write", "path");
  const content = requiredString(root, "write", "content");
  const fullPath = resolveToolPath(pathText, workspace, "write");

  return withMutationLock(async () => {
    const info = await statOrNull(fullPath);
    if (info?.isDirectory()) throw new Error(`path is a directory: ${pathText}`);
    const bom = info !== null && hasBom(await readFile(fullPath));
    await writeTextChecked(fullPath, content, bom);
    return `${info ? "Updated" : "Created"} ${displayToolPath(fullPath, workspace)}`;
  });
}

interface PatchHunk { context: string | null; oldLines: string[]; newLines: string[]; endOfFile: boolean; }
type PatchOp =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; hunks: PatchHunk[] };

async function applyPatch(argumentsJson: string, workspace: string): Promise<string> {
  const root = parseObject(argumentsJson, "patch", ["patchText"]);
  const ops = parsePatch(requiredString(root, "patch", "patchText"));

  return withMutationLock(async () => {
    const changes: Array<{ kind: "delete"; path: string } | { kind: "write"; path: string; content: string; bom: boolean }> = [];
    const seen = new Set<string>();

    for (const op of ops) {
      const fullPath = resolveToolPath(op.path, workspace, "patch");
      if (seen.has(fullPath)) throw new Error(`patch contains the same path more than once: ${op.path}`);
      seen.add(fullPath);

      if (op.kind === "add") {
        if (await statOrNull(fullPath)) throw new Error(`cannot add an existing path: ${op.path}`);
        changes.push({ kind: "write", path: fullPath, content: op.content, bom: false });
      } else if (op.kind === "delete") {
        await ensureRegularFile(fullPath, "patch");
        changes.push({ kind: "delete", path: fullPath });
      } else {
        await ensureRegularFile(fullPath, "patch");
        const rawBytes = await readFile(fullPath);
        if (rawBytes.includes(0)) throw new Error(`file is binary: ${fullPath}`);
        const bom = hasBom(rawBytes);
        const text = utf8Decoder.decode(bom ? rawBytes.subarray(3) : rawBytes);
        changes.push({ kind: "write", path: fullPath, content: applyUpdate(text, op.hunks, op.path), bom });
      }
    }

    for (const c of changes) {
      if (c.kind === "delete") await unlink(c.path);
      else await writeTextChecked(c.path, c.content, c.bom);
    }

    return changes.length === 1
      ? `Applied patch to ${displayToolPath(changes[0]!.path, workspace)}`
      : `Applied patch to ${changes.length} files`;
  });
}

function parsePatch(patchText: string): PatchOp[] {
  const lines = normalizeLF(patchText).split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  if (lines.length < 2 || lines[0] !== "*** Begin Patch" || lines[lines.length - 1] !== "*** End Patch") {
    throw new Error("patch must start with '*** Begin Patch' and end with '*** End Patch'");
  }

  const ops: PatchOp[] = [];
  const end = lines.length - 1;
  const cutPath = (line: string, marker: string) => {
    const p = line.slice(marker.length).trim();
    if (!p) throw new Error(`patch path is empty after '${marker}'`);
    return p;
  };

  for (let i = 1; i < end; ) {
    const line = lines[i]!;
    if (line.startsWith("*** Add File:")) {
      const path = cutPath(line, "*** Add File:");
      const added: string[] = [];
      for (i += 1; i < end && !lines[i]!.startsWith("***"); i++) {
        if (!lines[i]!.startsWith("+")) throw new Error(`invalid add line for ${path}: ${lines[i]}`);
        added.push(lines[i]!.slice(1));
      }
      if (!added.length) throw new Error(`add operation has no content: ${path}`);
      ops.push({ kind: "add", path, content: `${added.join("\n")}\n` });
    } else if (line.startsWith("*** Delete File:")) {
      ops.push({ kind: "delete", path: cutPath(line, "*** Delete File:") });
      i += 1;
    } else if (line.startsWith("*** Update File:")) {
      const path = cutPath(line, "*** Update File:");
      const hunks: PatchHunk[] = [];
      for (i += 1; i < end && lines[i]!.startsWith("@@"); ) {
        const context = lines[i]!.length === 2 ? null : lines[i]!.slice(2).trim();
        const oldLines: string[] = [];
        const newLines: string[] = [];
        let endOfFile = false;
        for (i += 1; i < end; i++) {
          const cur = lines[i]!;
          if (cur.startsWith("@@")) break;
          if (cur === "*** End of File") { endOfFile = true; i += 1; break; }
          if (cur.startsWith("***")) break;
          if (!cur || cur[0] === " ") {
            const v = cur ? cur.slice(1) : "";
            oldLines.push(v);
            newLines.push(v);
          } else if (cur[0] === "-") oldLines.push(cur.slice(1));
          else if (cur[0] === "+") newLines.push(cur.slice(1));
          else throw new Error(`invalid update line for ${path}: ${cur}`);
        }
        if (!oldLines.length && !newLines.length) throw new Error(`update hunk is empty: ${path}`);
        hunks.push({ context, oldLines, newLines, endOfFile });
      }
      if (!hunks.length) throw new Error(`update operation has no hunks: ${path}`);
      ops.push({ kind: "update", path, hunks });
    } else {
      throw new Error(`invalid patch line: ${line}`);
    }
  }
  return ops;
}

function findSequence(lines: readonly string[], seq: readonly string[], start: number): number {
  if (!seq.length) return -1;
  for (let i = Math.max(0, start); i + seq.length <= lines.length; i++) {
    if (seq.every((s, off) => lines[i + off] === s)) return i;
  }
  return -1;
}

function applyUpdate(sourceText: string, hunks: readonly PatchHunk[], fileDisplay: string): string {
  const lines = splitLines(sourceText);
  let cursor = 0;
  for (const hunk of hunks) {
    if (hunk.context !== null) {
      const idx = findSequence(lines, [hunk.context], cursor);
      if (idx < 0) throw new Error(`failed to find context '${hunk.context}' in ${fileDisplay}`);
      cursor = idx + 1;
    }
    const start = hunk.oldLines.length === 0
      ? (hunk.context === null ? lines.length : cursor)
      : findSequence(lines, hunk.oldLines, cursor);
    if (start < 0) throw new Error(`failed to find expected lines in ${fileDisplay}:\n${hunk.oldLines.join("\n")}`);
    if (hunk.endOfFile && start + hunk.oldLines.length !== lines.length) {
      throw new Error(`expected the patch hunk to end at the end of ${fileDisplay}`);
    }
    lines.splice(start, hunk.oldLines.length, ...hunk.newLines);
    cursor = start + hunk.newLines.length;
  }

  let content = lines.join("\n");
  if (sourceText.endsWith("\n") && lines.length > 0) content += "\n";
  return sourceText.includes("\r\n") ? content.replaceAll("\n", "\r\n") : content;
}
