import { readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";
import { parseObject, rejectUnknownProperties, requiredString } from "./args.ts";
import type { FunctionToolDefinition, ToolCall } from "./types.ts";

export const SEND_IMAGE_TOOL_NAME = "send_image";
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

export type SendImageSource =
  | { kind: "data"; data: Uint8Array; filename: string }
  | { kind: "url"; url: string };

export interface SendImageToolContext {
  sendImage(source: SendImageSource): Promise<void>;
}

export const sendImageToolDefinition: FunctionToolDefinition = {
  type: "function",
  name: SEND_IMAGE_TOOL_NAME,
  description:
    "Send an image directly to the user in QQ. Provide either a local image file `path` (png/jpg/gif/webp/bmp, up to 5 MiB) or a public `url` (http/https). Do not repeat an image link in your text reply once sent.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description:
          "Local image file path (relative to ~/.mona or absolute). Mutually exclusive with url.",
      },
      url: {
        type: "string",
        description: "Public http/https image URL. Mutually exclusive with path.",
      },
    },
    additionalProperties: false,
  },
};

export async function executeSendImageTool(
  call: ToolCall,
  workspace: string,
  context: SendImageToolContext | undefined,
): Promise<string> {
  if (!context) {
    throw new Error("send_image is unavailable in this environment");
  }

  const root = parseObject(call.arguments, SEND_IMAGE_TOOL_NAME);
  rejectUnknownProperties(root, SEND_IMAGE_TOOL_NAME, ["path", "url"]);

  const hasPath = "path" in root && root.path !== undefined;
  const hasUrl = "url" in root && root.url !== undefined;

  if (hasPath && hasUrl) {
    throw new Error("send_image accepts either 'path' or 'url', not both");
  }
  if (!hasPath && !hasUrl) {
    throw new Error("send_image requires either 'path' or 'url'");
  }

  if (hasUrl) {
    const urlText = requiredString(root, SEND_IMAGE_TOOL_NAME, "url").trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(urlText);
    } catch {
      throw new Error(`send_image field 'url' is not a valid URL: ${urlText}`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error("send_image field 'url' must use http or https");
    }

    await context.sendImage({ kind: "url", url: urlText });
    return `Sent image from ${urlText}`;
  }

  const pathText = requiredString(root, SEND_IMAGE_TOOL_NAME, "path").trim();
  if (!pathText) {
    throw new Error("send_image field 'path' must not be empty");
  }

  const fullPath = isAbsolute(pathText) ? resolve(pathText) : resolve(workspace, pathText);
  const info = await statOrNull(fullPath);
  if (!info) {
    throw new Error(`send_image file does not exist: ${fullPath}`);
  }
  if (info.isDirectory()) {
    throw new Error(`send_image path is a directory: ${fullPath}`);
  }
  if (info.size === 0) {
    throw new Error(`send_image file is empty: ${fullPath}`);
  }
  if (info.size > MAX_UPLOAD_BYTES) {
    throw new Error(`send_image file exceeds QQ 5 MiB direct upload limit (${info.size} bytes)`);
  }

  const data = new Uint8Array(await readFile(fullPath));
  const detected = detectImageFormat(data);
  if (!detected) {
    throw new Error(
      `send_image file is not a supported image (png, jpg, gif, webp, bmp): ${fullPath}`,
    );
  }

  const rawName = basename(fullPath);
  const filename = extname(rawName) ? rawName : `${rawName}.${detected.ext}`;

  await context.sendImage({ kind: "data", data, filename });
  return `Sent image ${displayPath(fullPath, workspace)} (${formatBytes(data.byteLength)})`;
}

export interface DetectedImageFormat {
  ext: "png" | "jpg" | "gif" | "webp" | "bmp";
  mime: string;
}

export function detectImageFormat(bytes: Uint8Array): DetectedImageFormat | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { ext: "png", mime: "image/png" };
  }

  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }

  // GIF: GIF87a / GIF89a
  if (
    bytes.length >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return { ext: "gif", mime: "image/gif" };
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { ext: "webp", mime: "image/webp" };
  }

  // BMP: BM
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { ext: "bmp", mime: "image/bmp" };
  }

  return null;
}

function displayPath(fullPath: string, workspace: string): string {
  const rel = relative(resolve(workspace), fullPath);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return rel;
  }
  return fullPath;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function statOrNull(path: string) {
  try {
    return await stat(path);
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: string }).code === "ENOENT"
    ) {
      return null;
    }
    throw err;
  }
}
