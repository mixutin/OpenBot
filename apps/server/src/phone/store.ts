/** phone_calls rows and the PhoneCall DTO. */
import type { PhoneCall } from "@openbot/shared";
import type { Db } from "../db/index.js";
import { nowIso, parseJson } from "../db/index.js";
import { newId } from "../lib/ids.js";

export type CallStatus = PhoneCall["status"];
export type TranscriptEntry = PhoneCall["transcript"][number];

export const FINAL_STATUSES: ReadonlySet<CallStatus> = new Set(["completed", "failed", "no-answer", "busy"]);

export interface PhoneCallRow {
  id: string;
  agent_id: string;
  user_id: string | null;
  direction: PhoneCall["direction"];
  number: string;
  status: CallStatus;
  reason: string;
  transcript: string;
  started_at: string;
  ended_at: string | null;
  cost_usd: number | null;
  provider_call_id: string | null;
}

export function callToDto(row: PhoneCallRow): PhoneCall {
  return {
    id: row.id,
    agentId: row.agent_id,
    userId: row.user_id,
    direction: row.direction,
    number: row.number,
    status: row.status,
    reason: row.reason,
    transcript: parseJson<TranscriptEntry[]>(row.transcript, []),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    costUsd: row.cost_usd,
  };
}

/** Map a provider's call status (Twilio CallStatus) to ours. */
export function mapProviderStatus(status: string | undefined): CallStatus | null {
  switch (status) {
    case "queued":
    case "initiated":
      return "queued";
    case "ringing":
      return "ringing";
    case "in-progress":
    case "answered":
      return "in-progress";
    case "completed":
      return "completed";
    case "busy":
      return "busy";
    case "no-answer":
      return "no-answer";
    case "failed":
    case "canceled":
      return "failed";
    default:
      return null;
  }
}

export class PhoneCallStore {
  constructor(private readonly db: Db) {}

  create(input: { agentId: string; userId: string | null; direction: PhoneCall["direction"]; number: string; reason: string; providerCallId?: string }): PhoneCallRow {
    const id = newId();
    this.db.run(
      `INSERT INTO phone_calls (id, agent_id, user_id, direction, number, status, reason, transcript, started_at, provider_call_id)
       VALUES (?, ?, ?, ?, ?, 'queued', ?, '[]', ?, ?)`,
      id,
      input.agentId,
      input.userId,
      input.direction,
      input.number,
      input.reason,
      nowIso(),
      input.providerCallId ?? null,
    );
    return this.get(id)!;
  }

  get(id: string): PhoneCallRow | undefined {
    return this.db.get<PhoneCallRow>("SELECT * FROM phone_calls WHERE id = ?", id);
  }

  getByProviderId(providerCallId: string): PhoneCallRow | undefined {
    return this.db.get<PhoneCallRow>("SELECT * FROM phone_calls WHERE provider_call_id = ? ORDER BY id DESC LIMIT 1", providerCallId);
  }

  list(opts: { userId?: string; limit?: number } = {}): PhoneCallRow[] {
    const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
    return opts.userId
      ? this.db.all<PhoneCallRow>("SELECT * FROM phone_calls WHERE user_id = ? ORDER BY id DESC LIMIT ?", opts.userId, limit)
      : this.db.all<PhoneCallRow>("SELECT * FROM phone_calls ORDER BY id DESC LIMIT ?", limit);
  }

  /** Outbound calls an agent placed since the given time. */
  /** Outbound calls to one person (any agent) since a time. */
  countRecentOutboundToUser(userId: string, sinceIso: string): number {
    return (
      this.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM phone_calls WHERE user_id = ? AND direction = 'outbound' AND started_at >= ?",
        userId,
        sinceIso,
      )?.n ?? 0
    );
  }

  /** Calls in one direction, workspace-wide or from/to one number, since a time. */
  countRecent(direction: "outbound" | "inbound", sinceIso: string, number?: string): number {
    return (
      this.db.get<{ n: number }>(
        `SELECT COUNT(*) AS n FROM phone_calls WHERE direction = ? AND started_at >= ?${number ? " AND number = ?" : ""}`,
        direction,
        sinceIso,
        ...(number ? [number] : []),
      )?.n ?? 0
    );
  }

  countRecentOutbound(agentId: string, sinceIso: string): number {
    return (
      this.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM phone_calls WHERE agent_id = ? AND direction = 'outbound' AND started_at >= ?",
        agentId,
        sinceIso,
      )?.n ?? 0
    );
  }

  /** Calls to this person that haven't ended yet. */
  activeForUser(userId: string): PhoneCallRow[] {
    return this.db.all<PhoneCallRow>(
      "SELECT * FROM phone_calls WHERE user_id = ? AND ended_at IS NULL AND status IN ('queued', 'ringing', 'in-progress')",
      userId,
    );
  }

  setProviderCallId(id: string, providerCallId: string): void {
    this.db.run("UPDATE phone_calls SET provider_call_id = ? WHERE id = ?", providerCallId, id);
  }

  /**
   * Change the status. A final status also sets ended_at. Once a call has a
   * final status it doesn't change any more (late or repeated callbacks).
   */
  setStatus(id: string, status: CallStatus): PhoneCallRow | undefined {
    const row = this.get(id);
    if (!row) return undefined;
    if (FINAL_STATUSES.has(row.status) || row.status === status) return row;
    const endedAt = FINAL_STATUSES.has(status) ? (row.ended_at ?? nowIso()) : row.ended_at;
    this.db.run("UPDATE phone_calls SET status = ?, ended_at = ? WHERE id = ?", status, endedAt, id);
    return this.get(id);
  }

  setTranscript(id: string, transcript: TranscriptEntry[]): void {
    this.db.run("UPDATE phone_calls SET transcript = ? WHERE id = ?", JSON.stringify(transcript), id);
  }

  setCost(id: string, costUsd: number): void {
    this.db.run("UPDATE phone_calls SET cost_usd = ? WHERE id = ?", costUsd, id);
  }
}
