import type { ImagePart } from "./types.ts";

const DATA_URL_RE = /^data:([^;,]+);base64,(.+)$/s;

export type ResolvedImage =
  | { kind: "inline"; mediaType: string; base64: string }
  | { kind: "url"; mediaType: string; url: string };

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function resolveImagePart(part: ImagePart): ResolvedImage {
  if (part.image instanceof Uint8Array) {
    return { kind: "inline", mediaType: part.mediaType, base64: uint8ArrayToBase64(part.image) };
  }
  const trimmed = part.image.trim();
  if (/^https?:\/\//.test(trimmed)) {
    return { kind: "url", mediaType: part.mediaType, url: trimmed };
  }
  const match = DATA_URL_RE.exec(trimmed);
  return {
    kind: "inline",
    mediaType: match?.[1] || part.mediaType,
    base64: match ? match[2]! : trimmed,
  };
}

export function imagePartToUrl(part: ImagePart): string {
  const resolved = resolveImagePart(part);
  return resolved.kind === "url" ? resolved.url : `data:${resolved.mediaType};base64,${resolved.base64}`;
}
