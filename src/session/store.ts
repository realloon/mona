import { createHash, randomBytes } from "node:crypto";
import { access, appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ImagePart, ModelMessage, TextPart } from "../ai/index.ts";
import { readJsonOrDefault, readTextOrNull, writeAtomic } from "../fs.ts";
import type { SessionIndex, SessionRecord, StoredImagePart, StoredMessage } from "./types.ts";

export interface SessionStoreOptions { monaHome?: string; now?: () => Date; }
export const DEFAULT_MONA_HOME = join(homedir(), ".mona");

const formatSessionId = (d: Date) =>
  `${d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${randomBytes(4).toString("hex")}`;

export async function saveMediaFile(monaHome: string, data: Uint8Array, ext: string): Promise<string> {
  const mediaDir = join(monaHome, "media");
  await mkdir(mediaDir, { recursive: true });
  const hash = createHash("sha256").update(data).digest("hex").slice(0, 32);
  const filePath = join(mediaDir, `${hash}.${ext.replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin"}`);
  if (!(await access(filePath).then(() => true, () => false))) await writeFile(filePath, data);
  return filePath;
}

async function hydratePart(part: TextPart | StoredImagePart): Promise<TextPart | ImagePart> {
  if (part.type === "text") return part;
  try {
    const b = await readFile(part.path);
    return { type: "image", image: new Uint8Array(b.buffer, b.byteOffset, b.byteLength), mediaType: part.mediaType };
  } catch {
    return { type: "text", text: `[Image unavailable: ${part.path}]` };
  }
}

export async function hydrateStoredMessage(msg: StoredMessage): Promise<ModelMessage> {
  if (msg.role === "assistant") return msg;
  if (msg.role === "user") {
    return { role: "user", content: typeof msg.content === "string" ? msg.content : await Promise.all(msg.content.map(hydratePart)) };
  }
  return {
    role: "tool",
    content: await Promise.all(
      msg.content.map(async (p) => ({ ...p, output: typeof p.output === "string" ? p.output : await Promise.all(p.output.map(hydratePart)) })),
    ),
  };
}

export class SessionStore {
  readonly monaHome: string;
  readonly sessionsDir: string;
  private readonly indexPath: string;
  private readonly now: () => Date;

  constructor(options: SessionStoreOptions = {}) {
    this.monaHome = options.monaHome ?? DEFAULT_MONA_HOME;
    this.sessionsDir = join(this.monaHome, "sessions");
    this.indexPath = join(this.sessionsDir, "index.json");
    this.now = options.now ?? (() => new Date());
  }

  getSessionPath(sessionId: string): string { return join(this.sessionsDir, `${sessionId}.jsonl`); }

  async getOrCreateActiveSession(chatKey: string): Promise<string> {
    const index = await this.readIndex();
    const id = index.active[chatKey];
    return id && (await access(this.getSessionPath(id)).then(() => true, () => false)) ? id : this.createSession(chatKey, index);
  }

  async resetSession(chatKey: string): Promise<string> { return this.createSession(chatKey, await this.readIndex()); }
  async getActiveModel(chatKey: string): Promise<string | undefined> { return (await this.readIndex()).models[chatKey]; }

  async setActiveModel(chatKey: string, modelName: string): Promise<void> {
    const index = await this.readIndex();
    await writeAtomic(this.indexPath, `${JSON.stringify({ ...index, models: { ...index.models, [chatKey]: modelName } }, null, 2)}\n`);
  }

  async loadStoredMessages(sessionId: string): Promise<StoredMessage[]> { return (await this.loadRawHistory(sessionId)).messages; }

  async loadSessionHistory(sessionId: string): Promise<{ messages: ModelMessage[]; lastMessageAt: Date | null }> {
    const { messages: stored, lastMessageAt } = await this.loadRawHistory(sessionId);
    return { messages: await Promise.all(stored.map(hydrateStoredMessage)), lastMessageAt };
  }

  async appendRecords(sessionId: string, records: SessionRecord[]): Promise<void> {
    if (!records.length) return;
    await mkdir(this.sessionsDir, { recursive: true });
    await appendFile(this.getSessionPath(sessionId), `${records.map((r) => JSON.stringify(r)).join("\n")}\n`, "utf8");
  }

  private async loadRawHistory(sessionId: string): Promise<{ messages: StoredMessage[]; lastMessageAt: Date | null }> {
    const raw = await readTextOrNull(this.getSessionPath(sessionId));
    if (raw === null) return { messages: [], lastMessageAt: null };
    const messages: StoredMessage[] = [];
    let lastTs: string | null = null;
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const record = JSON.parse(line) as SessionRecord;
      if (record.type === "item") { messages.push(record.message); lastTs = record.ts; }
    }
    const parsed = lastTs ? new Date(lastTs) : null;
    return { messages, lastMessageAt: parsed && Number.isFinite(parsed.getTime()) ? parsed : null };
  }

  private async createSession(chatKey: string, index: SessionIndex): Promise<string> {
    await mkdir(this.sessionsDir, { recursive: true });
    const createdDate = this.now();
    const id = formatSessionId(createdDate);
    await writeFile(this.getSessionPath(id), `${JSON.stringify({ type: "session", version: 2, id, chatKey, createdAt: createdDate.toISOString() })}\n`, "utf8");
    await writeAtomic(this.indexPath, `${JSON.stringify({ ...index, active: { ...index.active, [chatKey]: id } }, null, 2)}\n`);
    return id;
  }

  private async readIndex(): Promise<SessionIndex> {
    const parsed = await readJsonOrDefault<Partial<SessionIndex>>(this.indexPath, {});
    return {
      version: 2,
      active: parsed.active && typeof parsed.active === "object" ? parsed.active : {},
      models: parsed.models && typeof parsed.models === "object" ? parsed.models : {},
    };
  }
}
