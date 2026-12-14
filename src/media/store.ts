import { createHash } from "node:crypto";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  ImagePart,
  ModelMessage,
  TextPart,
  ToolResultOutput,
  UserContentPart,
} from "../ai/index.ts";
import type {
  StoredImagePart,
  StoredMessage,
  StoredToolResultOutput,
  StoredUserContentPart,
} from "../session/types.ts";

export async function saveMediaFile(
  monaHome: string,
  data: Uint8Array,
  ext: string,
): Promise<string> {
  const mediaDir = join(monaHome, "media");
  await mkdir(mediaDir, { recursive: true });
  const hash = createHash("sha256").update(data).digest("hex").slice(0, 32);
  const safeExt = ext.replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin";
  const filePath = join(mediaDir, `${hash}.${safeExt}`);

  try {
    await access(filePath);
    return filePath;
  } catch {
    await writeFile(filePath, data);
    return filePath;
  }
}

export async function hydrateStoredImagePart(
  part: StoredImagePart,
): Promise<ImagePart | TextPart> {
  try {
    const bytes = await readFile(part.path);
    return {
      type: "image",
      image: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      mediaType: part.mediaType,
    };
  } catch {
    return {
      type: "text",
      text: `[Image unavailable: ${part.path}]`,
    };
  }
}

export async function hydrateStoredUserContent(
  content: string | StoredUserContentPart[],
): Promise<string | UserContentPart[]> {
  if (typeof content === "string") {
    return content;
  }
  return Promise.all(
    content.map((part) => (part.type === "text" ? part : hydrateStoredImagePart(part))),
  );
}

export async function hydrateStoredToolOutput(
  output: StoredToolResultOutput,
): Promise<ToolResultOutput> {
  if (typeof output === "string") {
    return output;
  }
  return Promise.all(
    output.map((part) => (part.type === "text" ? part : hydrateStoredImagePart(part))),
  );
}

export async function hydrateStoredMessage(message: StoredMessage): Promise<ModelMessage> {
  if (message.role === "user") {
    return {
      role: "user",
      content: await hydrateStoredUserContent(message.content),
    };
  }

  if (message.role === "assistant") {
    return message;
  }

  return {
    role: "tool",
    content: await Promise.all(
      message.content.map(async (part) => ({
        type: "tool-result" as const,
        toolCallId: part.toolCallId,
        toolName: part.toolName,
        output: await hydrateStoredToolOutput(part.output),
      })),
    ),
  };
}
