import { randomBytes } from "node:crypto";
import { access, appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ResponseInputItem } from "../deepseek/types.ts";
import type { SessionHeaderRecord, SessionIndex, SessionRecord } from "./types.ts";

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

  async loadInputItems(sessionId: string): Promise<ResponseInputItem[]> {
    const { items } = await this.loadSessionHistory(sessionId);
    return items;
  }

  async loadSessionHistory(
    sessionId: string,
  ): Promise<{ items: ResponseInputItem[]; lastMessageAt: Date | null }> {
    let raw: string;
    try {
      raw = await readFile(this.getSessionPath(sessionId), "utf8");
    } catch (err) {
      if (isNotFoundError(err)) return { items: [], lastMessageAt: null };
      throw err;
    }

    const items: ResponseInputItem[] = [];
    let lastTs: string | null = null;
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const record = JSON.parse(trimmed) as SessionRecord;
      if (record.type === "item") {
        items.push(record.item);
        lastTs = record.ts;
      }
    }

    const parsedDate = lastTs ? new Date(lastTs) : null;
    const lastMessageAt =
      parsedDate && Number.isFinite(parsedDate.getTime()) ? parsedDate : null;
    return { items, lastMessageAt };
  }

  async appendRecords(sessionId: string, records: SessionRecord[]): Promise<void> {
    if (records.length === 0) return;
    await mkdir(this.sessionsDir, { recursive: true });
    const payload = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    await appendFile(this.getSessionPath(sessionId), payload, "utf8");
  }

  private async createSession(chatKey: string, index: SessionIndex): Promise<string> {
    await mkdir(this.sessionsDir, { recursive: true });

    const createdDate = this.now();
    const sessionId = formatSessionId(createdDate);
    const header: SessionHeaderRecord = {
      type: "session",
      version: 1,
      id: sessionId,
      chatKey,
      createdAt: createdDate.toISOString(),
    };

    await writeFile(this.getSessionPath(sessionId), JSON.stringify(header) + "\n", "utf8");

    const nextIndex: SessionIndex = {
      version: 1,
      active: {
        ...index.active,
        [chatKey]: sessionId,
      },
    };
    await this.writeIndex(nextIndex);

    return sessionId;
  }

  private async readIndex(): Promise<SessionIndex> {
    try {
      const raw = await readFile(this.indexPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<SessionIndex>;
      if (parsed && typeof parsed.active === "object" && parsed.active !== null) {
        return { version: 1, active: parsed.active };
      }
      return { version: 1, active: {} };
    } catch (err) {
      if (isNotFoundError(err)) {
        return { version: 1, active: {} };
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
