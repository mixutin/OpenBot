/**
 * Approvals: an agent (or its runtime, e.g. for sudo) asks a person to allow
 * something and waits. request() resolves when a person decides or the
 * request times out. Requests are stored in the approvals table, shown as an
 * approval card in the conversation and pushed as approval.requested /
 * approval.resolved realtime events.
 */
import type { Approval } from "@openbot/shared";
import type { ServerContext } from "../context.js";
import { memberKey } from "../chat/channels.js";
import { nowIso, parseJson } from "../db/index.js";
import { conflict, forbidden, notFound } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { isAdmin, type UserRow } from "../users/store.js";

export type ApprovalOutcome = "approved" | "denied" | "expired";

export interface ApprovalRequest {
  agentId: string;
  /** The person who must decide. Without one, the agent's owner, admins and the channel's members may. */
  userId?: string | null;
  /** Where the approval card goes. Defaults to the run's conversation, else the DM between userId and the agent. */
  channelId?: string | null;
  threadRootId?: string | null;
  /** The agent run asking, if any (used to find its conversation and to expire with it). */
  runId?: string | null;
  /** What is being approved, e.g. "sudo", "call", "agent", or a tool name. */
  kind: string;
  /** Short human summary, e.g. "Run sudo apt-get install ffmpeg". */
  title: string;
  /** Longer detail shown in the card (command, file path, ...). */
  detail?: string;
  /** Default 10 minutes. */
  timeoutMs?: number;
  /** Aborting expires the request (e.g. the run was stopped). */
  signal?: AbortSignal;
}

export interface RunLocation {
  channelId: string | null;
  threadRootId: string | null;
  userId: string | null;
}

interface ApprovalRow {
  id: string;
  agent_id: string;
  run_id: string | null;
  channel_id: string;
  tool: string;
  input: string;
  status: Approval["status"];
  decided_by: string | null;
  created_at: string;
  decided_at: string | null;
}

/** What we keep in the input column (the table has no columns for these). */
interface StoredInput {
  title: string;
  detail?: string;
  userId?: string | null;
  threadRootId?: string | null;
}

interface Waiter {
  resolve: (outcome: ApprovalOutcome) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

export const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60_000;
const MAX_TIMEOUT_MS = 24 * 60 * 60_000;

function toDto(row: ApprovalRow): Approval {
  const input = parseJson<StoredInput>(row.input, { title: row.tool });
  return {
    id: row.id,
    agentId: row.agent_id,
    channelId: row.channel_id,
    tool: row.tool,
    summary: input.title,
    input: input.detail ?? null,
    status: row.status,
    decidedBy: row.decided_by,
    createdAt: row.created_at,
  };
}

export class ApprovalService {
  private readonly waiters = new Map<string, Waiter>();
  private locateRun: (runId: string) => RunLocation | undefined = () => undefined;

  constructor(private readonly ctx: ServerContext) {
    // Nobody is waiting for requests left over from a previous run of the server.
    ctx.db.run("UPDATE approvals SET status = 'expired', decided_at = ? WHERE status = 'pending'", nowIso());
  }

  /** The runner tells us where its runs happen, so runtime requests that only know the runId land in the right chat. */
  setRunLocator(fn: (runId: string) => RunLocation | undefined): void {
    this.locateRun = fn;
  }

  getRow(id: string): ApprovalRow | undefined {
    return this.ctx.db.get<ApprovalRow>("SELECT * FROM approvals WHERE id = ?", id);
  }

  get(id: string): Approval | undefined {
    const row = this.getRow(id);
    return row ? toDto(row) : undefined;
  }

  /** Ask a person and wait for the answer. Never rejects. */
  request(req: ApprovalRequest): Promise<ApprovalOutcome> {
    if (req.signal?.aborted) return Promise.resolve("expired");
    const located = req.runId ? this.locateRun(req.runId) : undefined;
    const userId = req.userId ?? located?.userId ?? null;
    let channelId = req.channelId ?? located?.channelId ?? null;
    let threadRootId = req.channelId ? (req.threadRootId ?? null) : (located?.threadRootId ?? null);
    if (!channelId && userId) {
      channelId = this.directChannel(req.agentId, userId);
      threadRootId = null;
    }

    const id = newId();
    const stored: StoredInput = { title: req.title.slice(0, 300), detail: req.detail?.slice(0, 4000), userId, threadRootId };
    this.ctx.db.run(
      `INSERT INTO approvals (id, agent_id, run_id, channel_id, tool, input, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
      id,
      req.agentId,
      req.runId ?? null,
      channelId ?? "",
      req.kind,
      JSON.stringify(stored),
      nowIso(),
    );
    const approval = this.get(id)!;
    this.ctx.hub.toUsers(this.audience(approval, stored), { type: "approval.requested", approval });
    if (channelId) {
      try {
        this.ctx.messages.createAgentMessage(channelId, req.agentId, threadRootId, "complete", "", { approvalId: id, approval });
      } catch (err) {
        this.ctx.log.warn("Could not post the approval card:", err);
      }
    }

    return new Promise<ApprovalOutcome>((resolve) => {
      const timeout = Math.min(Math.max(req.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS, 1), MAX_TIMEOUT_MS);
      const onAbort = () => this.finish(id, "expired", null);
      const timer = setTimeout(onAbort, timeout);
      req.signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.set(id, { resolve, timer, cleanup: () => req.signal?.removeEventListener("abort", onAbort) });
    });
  }

  /** May this person decide? */
  canDecide(row: ApprovalRow, user: Pick<UserRow, "id" | "role">): boolean {
    const stored = parseJson<StoredInput>(row.input, { title: row.tool });
    if (stored.userId) return stored.userId === user.id;
    const agent = this.ctx.agents.get(row.agent_id);
    if (agent?.ownerId === user.id || isAdmin(user)) return true;
    return Boolean(row.channel_id) && this.ctx.channels.isMember(row.channel_id, { type: "user", id: user.id });
  }

  decide(id: string, user: Pick<UserRow, "id" | "role">, allow: boolean): Approval {
    const row = this.getRow(id);
    if (!row) throw notFound("This approval request doesn't exist.", "approval_not_found");
    if (!this.canDecide(row, user)) throw forbidden("This request is waiting for someone else's decision.", "not_your_approval");
    if (row.status !== "pending") throw conflict("This request has already been decided or has expired.", "approval_closed");
    return this.finish(id, allow ? "approved" : "denied", user.id)!;
  }

  /** Pending requests this person can decide, newest first. */
  pendingFor(user: Pick<UserRow, "id" | "role">): Approval[] {
    return this.ctx.db
      .all<ApprovalRow>("SELECT * FROM approvals WHERE status = 'pending' ORDER BY id DESC LIMIT 200")
      .filter((row) => this.canDecide(row, user))
      .map(toDto);
  }

  /** Expire every pending request of an agent (deleted, reset). */
  expireForAgent(agentId: string): void {
    for (const row of this.ctx.db.all<{ id: string }>("SELECT id FROM approvals WHERE agent_id = ? AND status = 'pending'", agentId)) {
      this.finish(row.id, "expired", null);
    }
  }

  /** Server shutdown: answer every waiter with "expired". */
  close(): void {
    for (const id of [...this.waiters.keys()]) this.finish(id, "expired", null);
  }

  private finish(id: string, outcome: ApprovalOutcome, decidedBy: string | null): Approval | undefined {
    const status: Approval["status"] = outcome === "approved" ? "allowed" : outcome === "denied" ? "denied" : "expired";
    const changed = this.ctx.db.run(
      "UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'",
      status,
      decidedBy,
      nowIso(),
      id,
    ).changes;
    const waiter = this.waiters.get(id);
    if (waiter) {
      this.waiters.delete(id);
      clearTimeout(waiter.timer);
      waiter.cleanup();
      waiter.resolve(changed ? outcome : "expired");
    }
    const row = this.getRow(id);
    if (!row) return undefined;
    const approval = toDto(row);
    if (changed) {
      const stored = parseJson<StoredInput>(row.input, { title: row.tool });
      this.ctx.hub.toUsers(this.audience(approval, stored), { type: "approval.resolved", approval });
      this.updateCard(approval);
    }
    return approval;
  }

  /** Keep the decision on the chat card, so it shows correctly after a reload. */
  private updateCard(approval: Approval): void {
    if (!approval.channelId) return;
    const rows = this.ctx.db.all<{ id: string }>(
      "SELECT id FROM messages WHERE channel_id = ? AND json_extract(metadata, '$.approvalId') = ?",
      approval.channelId,
      approval.id,
    );
    for (const { id } of rows) {
      try {
        this.ctx.messages.updateMessage(id, { metadata: { approval } });
      } catch (err) {
        this.ctx.log.warn("Could not update the approval card:", err);
      }
    }
  }

  /** People who see the card: the decider(s) and the conversation's members. */
  private audience(approval: Approval, stored: StoredInput): string[] {
    const ids = new Set<string>();
    if (stored.userId) ids.add(stored.userId);
    else {
      const owner = this.ctx.agents.get(approval.agentId)?.ownerId;
      if (owner) ids.add(owner);
    }
    if (approval.channelId) for (const id of this.ctx.channels.channelUserIds(approval.channelId)) ids.add(id);
    return [...ids];
  }

  private directChannel(agentId: string, userId: string): string | null {
    const key = memberKey([
      { type: "user", id: userId },
      { type: "agent", id: agentId },
    ]);
    return this.ctx.db.get<{ id: string }>("SELECT id FROM channels WHERE member_key = ? AND kind = 'dm'", key)?.id ?? null;
  }
}
