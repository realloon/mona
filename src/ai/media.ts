import type { ImagePart } from "./types.ts";

const DATA_URL_RE = /^data:([^;,]+);base64,(.+)$/s;

export interface ResolvedInlineImage {
  kind: "inline";
  mediaType: string;
  base64: string;
}

export interface ResolvedUrlImage {
  kind: "url";
  mediaType: string;
  url: string;
}

export type ResolvedImage = ResolvedInlineImage | ResolvedUrlImage;

export function resolveImagePart(part: ImagePart): ResolvedImage {
  if (part.image instanceof Uint8Array) {
    return {
      kind: "inline",
      mediaType: part.mediaType,
      base64: uint8ArrayToBase64(part.image),
    };
  }

  const trimmed = part.image.trim();
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    return {
      kind: "url",
      mediaType: part.mediaType,
      url: trimmed,
    };
  }

  const dataMatch = DATA_URL_RE.exec(trimmed);
  if (dataMatch) {
    return {
      kind: "inline",
      mediaType: dataMatch[1] || part.mediaType,
      base64: dataMatch[2]!,
    };
  }

  return {
    kind: "inline",
    mediaType: part.mediaType,
    base64: trimmed,
  };
}

export function imagePartToUrl(part: ImagePart): string {
  const resolved = resolveImagePart(part);
  if (resolved.kind === "url") {
    return resolved.url;
  }
  return `data:${resolved.mediaType};base64,${resolved.base64}`;
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }

  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}
