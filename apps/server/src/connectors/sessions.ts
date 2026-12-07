/**
 * Remembers which Claude Code session belongs to which chat conversation, so a
 * follow-up message continues the same conversation. Stored as JSON in the
 * data folder; written atomically.
 */
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../lib/logger.js";

export type PersonaMode = "default" | "fun";

export interface SessionRecord {
  /** Claude Code session id. Absent until the first answer. */
  sessionId?: string;
  mode: PersonaMode;
  updatedAt: number;
  turns: number;
}

interface FileShape {
  version: 1;
  sessions: Record<string, SessionRecord>;
}

export class SessionStore {
  private sessions = new Map<string, SessionRecord>();
  private saveTimer: NodeJS.Timeout | undefined;
  private dirty = false;

  constructor(
    private readonly file: string | undefined,
    private readonly idleMs: number,
    private readonly defaultMode: PersonaMode,
    private readonly log?: Logger,
    private readonly now: () => number = Date.now,
  ) {
    this.load();
  }

  private load(): void {
    if (!this.file || !fs.existsSync(this.file)) return;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8")) as FileShape;
      if (data?.version === 1 && data.sessions && typeof data.sessions === "object") {
        for (const [k, v] of Object.entries(data.sessions)) {
          if (v && typeof v.updatedAt === "number") this.sessions.set(k, v);
        }
      }
      this.prune();
    } catch (err) {
      this.log?.warn(`Could not read ${this.file}, starting with no saved conversations:`, (err as Error).message);
    }
  }

  private isExpired(r: SessionRecord): boolean {
    return this.now() - r.updatedAt > this.idleMs;
  }

  /** The live record for `key`, or a fresh one if none or expired. Does not save. */
  get(key: string): SessionRecord {
    const r = this.sessions.get(key);
    if (r && !this.isExpired(r)) return { ...r };
    // Expired: keep the mode the user picked, forget the conversation.
    return { mode: r?.mode ?? this.defaultMode, updatedAt: this.now(), turns: 0 };
  }

  set(key: string, record: SessionRecord): void {
    this.sessions.set(key, { ...record, updatedAt: this.now() });
    this.scheduleSave();
  }

  /** Forget the conversation for `key` (keeps the chosen mode). */
  reset(key: string): void {
    const r = this.sessions.get(key);
    if (!r) return;
    this.sessions.set(key, { mode: r.mode, updatedAt: this.now(), turns: 0 });
    this.scheduleSave();
  }

  setMode(key: string, mode: PersonaMode): void {
    // Changing persona starts a new conversation so the new system prompt applies.
    this.sessions.set(key, { mode, updatedAt: this.now(), turns: 0 });
    this.scheduleSave();
  }

  get size(): number {
    return this.sessions.size;
  }

  prune(): void {
    // Keep mode-only records for 30 days; drop expired conversations.
    const keepMs = Math.max(this.idleMs, 30 * 24 * 3600 * 1000);
    for (const [k, r] of this.sessions) {
      if (this.now() - r.updatedAt > keepMs) this.sessions.delete(k);
      else if (this.isExpired(r) && r.sessionId) this.sessions.set(k, { mode: r.mode, updatedAt: r.updatedAt, turns: 0 });
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.flush();
    }, 500);
    this.saveTimer.unref?.();
  }

  /** Write to disk now. */
  flush(): void {
    if (!this.file || !this.dirty) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    this.dirty = false;
    const data: FileShape = { version: 1, sessions: Object.fromEntries(this.sessions) };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      const json = JSON.stringify(data, null, 2);
      fs.writeFileSync(tmp, json);
      try {
        fs.renameSync(tmp, this.file);
      } catch (err) {
        // Windows can refuse to replace a file another process (e.g. antivirus) holds open.
        fs.writeFileSync(this.file, json);
        fs.rmSync(tmp, { force: true });
        if ((err as NodeJS.ErrnoException).code !== "EPERM" && (err as NodeJS.ErrnoException).code !== "EBUSY") throw err;
      }
    } catch (err) {
      this.dirty = true;
      this.log?.warn(`Could not save conversations to ${this.file}:`, (err as Error).message);
    }
  }
}
