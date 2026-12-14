import { randomBytes } from "node:crypto";
import { access, appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelMessage } from "../ai/index.ts";
import { hydrateStoredMessage } from "../media/store.ts";
import type { SessionHeaderRecord, SessionIndex, SessionRecord, StoredMessage } from "./types.ts";

export interface SessionStoreOptions {
  monaHome?: string;
  now?: () => Date;
}

export const DEFAULT_MONA_HOME = join(homedir(), ".mona");

function formatSessionId(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const y = date.getUTCFullYear();
  const m = pad(date.getUTCMonth() + 1);
  const d = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mm = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  const suffix = randomBytes(4).toString("hex");
  return `${y}${m}${d}-${hh}${mm}${ss}-${suffix}`;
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

  getSessionPath(sessionId: string): string {
    return join(this.sessionsDir, `${sessionId}.jsonl`);
  }

  async getOrCreateActiveSession(chatKey: string): Promise<string> {
    const index = await this.readIndex();
    const existingId = index.active[chatKey];

    if (existingId && (await this.fileExists(this.getSessionPath(existingId)))) {
      return existingId;
    }

    return this.createSession(chatKey, index);
  }

  async resetSession(chatKey: string): Promise<string> {
    const index = await this.readIndex();
    return this.createSession(chatKey, index);
  }

  async getActiveModel(chatKey: string): Promise<string | undefined> {
    const index = await this.readIndex();
    return index.models[chatKey];
  }

  async setActiveModel(chatKey: string, modelName: string): Promise<void> {
    const index = await this.readIndex();
    const nextIndex: SessionIndex = {
      version: 2,
      active: { ...index.active },
      models: {
        ...index.models,
        [chatKey]: modelName,
      },
    };
    await this.writeIndex(nextIndex);
  }

  async loadStoredMessages(sessionId: string): Promise<StoredMessage[]> {
    const { messages } = await this.loadRawHistory(sessionId);
    return messages;
  }

  async loadSessionHistory(
    sessionId: string,
  ): Promise<{ messages: ModelMessage[]; lastMessageAt: Date | null }> {
    const { messages: stored, lastMessageAt } = await this.loadRawHistory(sessionId);
    const messages = await Promise.all(stored.map(hydrateStoredMessage));
    return { messages, lastMessageAt };
  }

  async appendRecords(sessionId: string, records: SessionRecord[]): Promise<void> {
    if (records.length === 0) return;
    await mkdir(this.sessionsDir, { recursive: true });
    const payload = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    await appendFile(this.getSessionPath(sessionId), payload, "utf8");
  }

  private async loadRawHistory(
    sessionId: string,
  ): Promise<{ messages: StoredMessage[]; lastMessageAt: Date | null }> {
    let raw: string;
    try {
      raw = await readFile(this.getSessionPath(sessionId), "utf8");
    } catch (err) {
      if (isNotFoundError(err)) return { messages: [], lastMessageAt: null };
      throw err;
    }

    const messages: StoredMessage[] = [];
    let lastTs: string | null = null;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const record = JSON.parse(trimmed) as SessionRecord;
      if (record.type === "item") {
        messages.push(record.message);
        lastTs = record.ts;
      }
    }

    const parsedDate = lastTs ? new Date(lastTs) : null;
    const lastMessageAt =
      parsedDate && Number.isFinite(parsedDate.getTime()) ? parsedDate : null;
    return { messages, lastMessageAt };
  }

  private async createSession(chatKey: string, index: SessionIndex): Promise<string> {
    await mkdir(this.sessionsDir, { recursive: true });

    const createdDate = this.now();
    const sessionId = formatSessionId(createdDate);
    const header: SessionHeaderRecord = {
      type: "session",
      version: 2,
      id: sessionId,
      chatKey,
      createdAt: createdDate.toISOString(),
    };

    await writeFile(this.getSessionPath(sessionId), JSON.stringify(header) + "\n", "utf8");

    const nextIndex: SessionIndex = {
      version: 2,
      active: {
        ...index.active,
        [chatKey]: sessionId,
      },
      models: { ...index.models },
    };
    await this.writeIndex(nextIndex);

    return sessionId;
  }

  private async readIndex(): Promise<SessionIndex> {
    try {
      const raw = await readFile(this.indexPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SessionIndex>;
      return {
        version: 2,
        active:
          parsed && typeof parsed.active === "object" && parsed.active !== null
            ? parsed.active
            : {},
        models:
          parsed && typeof parsed.models === "object" && parsed.models !== null
            ? parsed.models
            : {},
      };
    } catch (err) {
      if (isNotFoundError(err)) {
        return { version: 2, active: {}, models: {} };
      }
      throw err;
    }
  }

  private async writeIndex(index: SessionIndex): Promise<void> {
    await mkdir(this.sessionsDir, { recursive: true });
    const tmpPath = `${this.indexPath}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmpPath, JSON.stringify(index, null, 2) + "\n", "utf8");
    await rename(tmpPath, this.indexPath);
  }

  private async fileExists(path: string): Promise<boolean> {
    try {
      await access(path);
      return true;
    } catch (err) {
      if (isNotFoundError(err)) return false;
      throw err;
    }
  }
}

function isNotFoundError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "ENOENT"
  );
}
