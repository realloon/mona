import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { statOrNull } from "../fs.ts";
import { parseObject, requiredString, type ToolCall, type ToolDefinition } from "./args.ts";
import { displayToolPath, resolveToolPath } from "./file.ts";

export const SEND_IMAGE_TOOL_NAME = "send_image";
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

export type SendImageSource = { kind: "data"; data: Uint8Array; filename: string } | { kind: "url"; url: string };
export interface SendImageToolContext { sendImage(source: SendImageSource): Promise<void>; }
export interface DetectedImageFormat { ext: "png" | "jpg" | "gif" | "webp" | "bmp"; mime: string; }

export const sendImageToolDefinition: ToolDefinition = {
  name: SEND_IMAGE_TOOL_NAME,
  description: "Send an image directly to the user in QQ. Provide either a local image file `path` (png/jpg/gif/webp/bmp, up to 5 MiB) or a public `url` (http/https). Do not repeat an image link in your text reply once sent.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Local image file path (relative to ~/.mona or absolute). Mutually exclusive with url." },
      url: { type: "string", description: "Public http/https image URL. Mutually exclusive with path." },
    },
    additionalProperties: false,
  },
};

export async function executeSendImageTool(
  call: ToolCall,
  workspace: string,
  context: SendImageToolContext | undefined,
): Promise<string> {
  if (!context) throw new Error("send_image is unavailable in this environment");
  const root = parseObject(call.arguments, SEND_IMAGE_TOOL_NAME, ["path", "url"]);
  const hasPath = root.path !== undefined;
  const hasUrl = root.url !== undefined;
  if (hasPath && hasUrl) throw new Error("send_image accepts either 'path' or 'url', not both");
  if (!hasPath && !hasUrl) throw new Error("send_image requires either 'path' or 'url'");

  if (hasUrl) {
    const urlText = requiredString(root, SEND_IMAGE_TOOL_NAME, "url").trim();
    let parsed: URL;
    try { parsed = new URL(urlText); } catch { throw new Error(`send_image field 'url' is not a valid URL: ${urlText}`); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("send_image field 'url' must use http or https");
    }
    await context.sendImage({ kind: "url", url: urlText });
    return `Sent image from ${urlText}`;
  }

  const fullPath = resolveToolPath(requiredString(root, SEND_IMAGE_TOOL_NAME, "path").trim(), workspace, SEND_IMAGE_TOOL_NAME);
  const info = await statOrNull(fullPath);
  if (!info) throw new Error(`send_image file does not exist: ${fullPath}`);
  if (info.isDirectory()) throw new Error(`send_image path is a directory: ${fullPath}`);
  if (info.size === 0) throw new Error(`send_image file is empty: ${fullPath}`);
  if (info.size > MAX_UPLOAD_BYTES) throw new Error(`send_image file exceeds QQ 5 MiB direct upload limit (${info.size} bytes)`);

  const data = new Uint8Array(await readFile(fullPath));
  const detected = detectImageFormat(data);
  if (!detected) throw new Error(`send_image file is not a supported image (png, jpg, gif, webp, bmp): ${fullPath}`);

  const rawName = basename(fullPath);
  const filename = extname(rawName) ? rawName : `${rawName}.${detected.ext}`;
  await context.sendImage({ kind: "data", data, filename });
  return `Sent image ${displayToolPath(fullPath, workspace)} (${formatBytes(data.byteLength)})`;
}

const matchesBytes = (b: Uint8Array, offset: number, sig: readonly number[]) =>
  b.length >= offset + sig.length && sig.every((v, i) => b[offset + i] === v);

export function detectImageFormat(bytes: Uint8Array): DetectedImageFormat | null {
  if (matchesBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { ext: "png", mime: "image/png" };
  if (matchesBytes(bytes, 0, [0xff, 0xd8, 0xff])) return { ext: "jpg", mime: "image/jpeg" };
  if (matchesBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38]) && bytes.length >= 6 && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return { ext: "gif", mime: "image/gif" };
  }
  if (matchesBytes(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && matchesBytes(bytes, 8, [0x57, 0x45, 0x42, 0x50])) {
    return { ext: "webp", mime: "image/webp" };
  }
  if (matchesBytes(bytes, 0, [0x42, 0x4d])) return { ext: "bmp", mime: "image/bmp" };
  return null;
}

export const formatBytes = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
