/**
 * Sign-in sessions. The browser holds a random token in an http-only
 * cookie; the database only stores its sha256, so a leaked database can't
 * be used to sign in. Sessions slide: each use extends them to 30 days.
 */
import type { Db } from "../db/index.js";
import { nowIso } from "../db/index.js";
import type { UserRow } from "../users/store.js";
import { randomToken, sha256 } from "./crypto.js";

export const SESSION_COOKIE = "openbot_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Don't rewrite the session row on every request; once a minute is enough. */
const TOUCH_INTERVAL_MS = 60 * 1000;

export interface SessionLookup {
  sessionId: string;
  user: UserRow;
  /** True when the expiry moved and the cookie should be re-sent. */
  refreshed: boolean;
}

export class SessionStore {
  constructor(private readonly db: Db) {}

  /** Create a session and return the raw token for the cookie. */
  create(userId: string, userAgent?: string): string {
    const token = randomToken();
    const now = Date.now();
    this.db.run(
      "INSERT INTO auth_sessions (id, user_id, created_at, expires_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)",
      sha256(token),
      userId,
      new Date(now).toISOString(),
      new Date(now + SESSION_TTL_MS).toISOString(),
      new Date(now).toISOString(),
      userAgent?.slice(0, 300) ?? null,
    );
    return token;
  }

  /** Resolve a cookie token to its (enabled) user, extending the session. */
  lookup(token: string | undefined): SessionLookup | null {
    if (!token || token.length > 200) return null;
    const id = sha256(token);
    const row = this.db.get<{ expires_at: string; last_seen_at: string; user_id: string }>(
      "SELECT expires_at, last_seen_at, user_id FROM auth_sessions WHERE id = ?",
      id,
    );
    if (!row) return null;
    const now = Date.now();
    if (Date.parse(row.expires_at) <= now) {
      this.db.run("DELETE FROM auth_sessions WHERE id = ?", id);
      return null;
    }
    const user = this.db.get<UserRow>("SELECT * FROM users WHERE id = ? AND disabled_at IS NULL", row.user_id);
    if (!user) return null;
    let refreshed = false;
    if (now - Date.parse(row.last_seen_at) > TOUCH_INTERVAL_MS) {
      this.db.run(
        "UPDATE auth_sessions SET last_seen_at = ?, expires_at = ? WHERE id = ?",
        new Date(now).toISOString(),
        new Date(now + SESSION_TTL_MS).toISOString(),
        id,
      );
      refreshed = true;
    }
    return { sessionId: id, user, refreshed };
  }

  /** The session exists and hasn't expired (doesn't extend it). */
  isActive(sessionId: string): boolean {
    const row = this.db.get<{ expires_at: string }>("SELECT expires_at FROM auth_sessions WHERE id = ?", sessionId);
    return Boolean(row && Date.parse(row.expires_at) > Date.now());
  }

  delete(sessionId: string): void {
    this.db.run("DELETE FROM auth_sessions WHERE id = ?", sessionId);
  }

  deleteForUser(userId: string): void {
    this.db.run("DELETE FROM auth_sessions WHERE user_id = ?", userId);
  }

  pruneExpired(): number {
    return this.db.run("DELETE FROM auth_sessions WHERE expires_at <= ?", nowIso()).changes;
  }
}
