/**
 * Per-run tokens for the LLM proxy. Claude Code gets one as
 * ANTHROPIC_AUTH_TOKEN; the proxy maps it back to the agent, the person and
 * the run. Tokens live only in memory: a server restart ends every run anyway.
 */
import { createHash, randomBytes } from "node:crypto";

export interface RunIdentity {
  agentId: string;
  /** Person on whose behalf the run happens; null for runs nobody triggered. */
  userId: string | null;
  runId: string;
}

interface Entry extends RunIdentity {
  expiresAt: number;
}

/** Long enough for any single run; release() normally revokes much sooner. */
export const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

export class RunTokens {
  /** Keyed by sha256(token), so the raw tokens are not kept around. */
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly ttlMs = DEFAULT_TOKEN_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  issue(identity: RunIdentity): string {
    this.prune();
    const token = `obr_${randomBytes(32).toString("base64url")}`;
    this.entries.set(hash(token), { ...identity, expiresAt: this.now() + this.ttlMs });
    return token;
  }

  lookup(token: string | undefined | null): RunIdentity | null {
    if (!token) return null;
    const key = hash(token);
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return null;
    }
    return { agentId: entry.agentId, userId: entry.userId, runId: entry.runId };
  }

  revoke(token: string): void {
    this.entries.delete(hash(token));
  }

  /** Revoke every token of an agent (e.g. its environment was reset or deleted). */
  revokeAgent(agentId: string): void {
    for (const [key, entry] of this.entries) if (entry.agentId === agentId) this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }

  private prune(): void {
    const now = this.now();
    for (const [key, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(key);
  }
}

/** The token from `Authorization: Bearer <token>` or `x-api-key`. */
export function tokenFromHeaders(headers: Record<string, string | string[] | undefined>): string | null {
  const auth = headers.authorization;
  const authValue = Array.isArray(auth) ? auth[0] : auth;
  if (authValue) {
    const m = /^Bearer\s+(\S+)\s*$/i.exec(authValue);
    if (m) return m[1]!;
  }
  const key = headers["x-api-key"];
  const keyValue = Array.isArray(key) ? key[0] : key;
  return keyValue?.trim() || null;
}
