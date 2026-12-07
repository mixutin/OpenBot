/**
 * Agent records ("AI employees"). This is the minimal store chat and
 * seeding need; HTTP routes, runtimes and the runner are added by the
 * agents module.
 */
import {
  DEFAULT_MODEL,
  EFFORT_LEVELS,
  type Agent,
  type AgentCapabilities,
  type AgentInput,
  type AgentStatus,
  type EffortLevel,
} from "@openbot/shared";
import type { Db } from "../db/index.js";
import { nowIso, parseJson } from "../db/index.js";
import { avatarColorFor, uniqueHandle } from "../lib/handles.js";
import { newId } from "../lib/ids.js";
import { claimHandle, isHandleTaken } from "../users/store.js";

export interface AgentRow {
  id: string;
  name: string;
  handle: string;
  title: string;
  avatar_color: string;
  owner_id: string;
  visibility: Agent["visibility"];
  model: string;
  effort: EffortLevel;
  instructions: string;
  runtime: Agent["runtime"];
  capabilities: string;
  status: AgentStatus;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export const DEFAULT_CAPABILITIES: AgentCapabilities = { desktop: false, web: true, shell: true, phone: false };

export function agentToDto(row: AgentRow): Agent {
  return {
    id: row.id,
    name: row.name,
    handle: row.handle,
    title: row.title,
    avatarColor: row.avatar_color,
    ownerId: row.owner_id,
    visibility: row.visibility,
    model: row.model,
    effort: row.effort,
    instructions: row.instructions,
    runtime: row.runtime,
    capabilities: { ...DEFAULT_CAPABILITIES, ...parseJson<Partial<AgentCapabilities>>(row.capabilities, {}) },
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type AgentPatch = Partial<AgentInput> & { status?: AgentStatus };

export class AgentStore {
  constructor(private readonly db: Db) {}

  create(input: AgentInput & { ownerId: string }): Agent {
    const id = newId();
    const now = nowIso();
    const handle = input.handle
      ? claimHandle(this.db, input.handle)
      : uniqueHandle(input.name, (h) => isHandleTaken(this.db, h), "agent");
    const effort = input.effort && EFFORT_LEVELS.includes(input.effort) ? input.effort : "medium";
    this.db.run(
      `INSERT INTO agents (id, name, handle, title, avatar_color, owner_id, visibility, model, effort, instructions,
         runtime, capabilities, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?)`,
      id,
      input.name.trim(),
      handle,
      input.title?.trim() ?? "",
      input.avatarColor ?? avatarColorFor(id),
      input.ownerId,
      input.visibility ?? "workspace",
      input.model ?? DEFAULT_MODEL,
      effort,
      input.instructions ?? "",
      input.runtime ?? "local",
      JSON.stringify({ ...DEFAULT_CAPABILITIES, ...input.capabilities }),
      now,
      now,
    );
    return this.get(id)!;
  }

  /** A live (not deleted) agent. */
  getRow(id: string): AgentRow | undefined {
    return this.db.get<AgentRow>("SELECT * FROM agents WHERE id = ? AND deleted_at IS NULL", id);
  }

  get(id: string): Agent | undefined {
    const row = this.getRow(id);
    return row ? agentToDto(row) : undefined;
  }

  getByHandle(handle: string): Agent | undefined {
    const row = this.db.get<AgentRow>("SELECT * FROM agents WHERE handle = ? AND deleted_at IS NULL", handle);
    return row ? agentToDto(row) : undefined;
  }

  /** Live agents; with viewerId, only those the person may see (workspace-wide or their own). */
  list(viewerId?: string): Agent[] {
    const rows = viewerId
      ? this.db.all<AgentRow>(
          "SELECT * FROM agents WHERE deleted_at IS NULL AND (visibility = 'workspace' OR owner_id = ?) ORDER BY name COLLATE NOCASE",
          viewerId,
        )
      : this.db.all<AgentRow>("SELECT * FROM agents WHERE deleted_at IS NULL ORDER BY name COLLATE NOCASE");
    return rows.map(agentToDto);
  }

  isVisibleTo(agent: Pick<Agent, "visibility" | "ownerId">, userId: string): boolean {
    return agent.visibility === "workspace" || agent.ownerId === userId;
  }

  update(id: string, patch: AgentPatch): Agent {
    const current = this.get(id);
    if (!current) throw new Error(`Agent ${id} not found`);
    const handle = patch.handle !== undefined ? claimHandle(this.db, patch.handle, { type: "agent", id }) : current.handle;
    const next = {
      name: patch.name?.trim() ?? current.name,
      title: patch.title?.trim() ?? current.title,
      avatarColor: patch.avatarColor ?? current.avatarColor,
      visibility: patch.visibility ?? current.visibility,
      model: patch.model ?? current.model,
      effort: patch.effort ?? current.effort,
      instructions: patch.instructions ?? current.instructions,
      runtime: patch.runtime ?? current.runtime,
      capabilities: { ...current.capabilities, ...patch.capabilities },
      status: patch.status ?? current.status,
    };
    this.db.run(
      `UPDATE agents SET name = ?, handle = ?, title = ?, avatar_color = ?, visibility = ?, model = ?, effort = ?,
         instructions = ?, runtime = ?, capabilities = ?, status = ?, updated_at = ? WHERE id = ?`,
      next.name,
      handle,
      next.title,
      next.avatarColor,
      next.visibility,
      next.model,
      next.effort,
      next.instructions,
      next.runtime,
      JSON.stringify(next.capabilities),
      next.status,
      nowIso(),
      id,
    );
    return this.get(id)!;
  }

  /** Soft delete: the agent disappears and frees its handle; its old messages stay. */
  softDelete(id: string): boolean {
    return this.db.transaction(() => {
      const changed = this.db.run("UPDATE agents SET deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL", nowIso(), nowIso(), id).changes;
      if (changed) this.db.run("DELETE FROM channel_members WHERE member_type = 'agent' AND member_id = ?", id);
      return changed > 0;
    });
  }
}
