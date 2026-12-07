/**
 * Channels, direct messages and group chats; membership and read state.
 *
 * Rules:
 * - Public channels are visible to everyone and anyone can join them.
 * - Private channels, DMs and group chats are visible only to their members.
 * - DMs and group chats are de-duplicated by member_key (sorted member list),
 *   so opening a DM with the same people returns the existing one.
 * - Members can be any mix of people and agents.
 */
import type { Channel, ChannelInput, MemberRef } from "@openbot/shared";
import type { AgentStore } from "../agents/store.js";
import type { Db } from "../db/index.js";
import { bool, nowIso } from "../db/index.js";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import type { Membership, RealtimeHub } from "../realtime/hub.js";
import { isAdmin, type UserRow, type UserStore } from "../users/store.js";
import { memberToDto, type ChannelInfo, type ChannelRow, type MemberRow } from "./types.js";

export const CHANNEL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,79}$/;

/** "Team Updates!" -> "team-updates". */
export function normalizeChannelName(name: string): string {
  return name
    .trim()
    .replace(/^#/, "")
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, 80);
}

/** Sorted, de-duplicated "type:id" list used to find an existing DM or group chat. */
export function memberKey(members: MemberRef[]): string {
  return [...new Set(members.map((m) => `${m.type}:${m.id}`))].sort().join(",");
}

function dedupe(members: MemberRef[]): MemberRef[] {
  const seen = new Set<string>();
  return members.filter((m) => {
    const key = `${m.type}:${m.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

type Viewer = Pick<UserRow, "id" | "role">;

export interface CreateChannelOptions {
  kind: Channel["kind"];
  name?: string | null;
  topic?: string;
  isPrivate?: boolean;
  createdBy: string;
  /** All members, including the creator. */
  members: MemberRef[];
}

export class ChannelService implements Membership {
  constructor(
    private readonly db: Db,
    private readonly hub: RealtimeHub,
    private readonly users: UserStore,
    private readonly agents: AgentStore,
  ) {}

  // ---- reads -------------------------------------------------------------

  getRow(id: string): ChannelRow | undefined {
    return this.db.get<ChannelRow>("SELECT * FROM channels WHERE id = ?", id);
  }

  findByName(name: string): ChannelRow | undefined {
    return this.db.get<ChannelRow>("SELECT * FROM channels WHERE kind = 'channel' AND name = ?", name);
  }

  memberRows(channelId: string): MemberRow[] {
    return this.db.all<MemberRow>("SELECT * FROM channel_members WHERE channel_id = ? ORDER BY joined_at, member_id", channelId);
  }

  memberRow(channelId: string, member: MemberRef): MemberRow | undefined {
    return this.db.get<MemberRow>(
      "SELECT * FROM channel_members WHERE channel_id = ? AND member_type = ? AND member_id = ?",
      channelId,
      member.type,
      member.id,
    );
  }

  channelUserIds(channelId: string): string[] {
    return this.db
      .all<{ member_id: string }>("SELECT member_id FROM channel_members WHERE channel_id = ? AND member_type = 'user'", channelId)
      .map((r) => r.member_id);
  }

  isMember(channelId: string, member: MemberRef): boolean {
    return this.memberRow(channelId, member) !== undefined;
  }

  canView(row: ChannelRow, viewer: Viewer): boolean {
    if (row.kind === "channel" && !row.is_private) return true;
    return this.isMember(row.id, { type: "user", id: viewer.id });
  }

  /** The channel if the viewer may see it; otherwise 404 (private channels don't reveal they exist). */
  requireViewable(id: string, viewer: Viewer): ChannelRow {
    const row = this.getRow(id);
    if (!row || !this.canView(row, viewer)) throw notFound("This conversation doesn't exist or you don't have access to it.", "channel_not_found");
    return row;
  }

  /** The channel if the viewer is a member (needed to post). */
  requireMember(id: string, viewer: Viewer): ChannelRow {
    const row = this.requireViewable(id, viewer);
    if (!this.isMember(id, { type: "user", id: viewer.id })) {
      throw forbidden(`Join #${row.name ?? "this channel"} to post in it.`, "not_a_member");
    }
    return row;
  }

  info(row: ChannelRow): ChannelInfo {
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      topic: row.topic,
      isPrivate: Boolean(row.is_private),
      createdBy: row.created_by,
      createdAt: row.created_at,
      archived: row.archived_at !== null,
      members: this.memberRows(row.id).map(memberToDto),
    };
  }

  /** The channel as one person sees it, with their unread and mention counts. */
  toDto(row: ChannelRow, userId: string): Channel {
    const lastReadId = this.memberRow(row.id, { type: "user", id: userId })?.last_read_id ?? null;
    const member = this.isMember(row.id, { type: "user", id: userId });
    const counts = member
      ? this.db.get<{ unread: number; mentions: number }>(
          `SELECT
             (SELECT COUNT(*) FROM messages m
               WHERE m.channel_id = $c AND m.thread_root_id IS NULL AND m.deleted_at IS NULL
                 AND m.id > $r AND NOT (m.author_type = 'user' AND m.author_id = $u)) AS unread,
             (SELECT COUNT(*) FROM messages m
               WHERE m.channel_id = $c AND m.deleted_at IS NULL AND m.id > $r
                 AND NOT (m.author_type = 'user' AND m.author_id = $u)
                 AND EXISTS (SELECT 1 FROM json_each(m.metadata, '$.mentions') j
                             WHERE json_extract(j.value, '$.type') = 'user' AND json_extract(j.value, '$.id') = $u)) AS mentions`,
          { c: row.id, r: lastReadId ?? "", u: userId },
        )
      : undefined;
    const last = this.db.get<{ at: string | null }>(
      "SELECT MAX(created_at) AS at FROM messages WHERE channel_id = ? AND deleted_at IS NULL",
      row.id,
    );
    return {
      ...this.info(row),
      unreadCount: counts?.unread ?? 0,
      mentionCount: counts?.mentions ?? 0,
      lastMessageAt: last?.at ?? null,
      lastReadId,
    };
  }

  /** Conversations the person belongs to (not archived), most recent activity first. */
  listForUser(user: Viewer): Channel[] {
    const rows = this.db.all<ChannelRow>(
      `SELECT c.* FROM channels c
       JOIN channel_members cm ON cm.channel_id = c.id AND cm.member_type = 'user' AND cm.member_id = ?
       WHERE c.archived_at IS NULL ORDER BY c.id`,
      user.id,
    );
    return rows.map((r) => this.toDto(r, user.id));
  }

  /** Public channels anyone can join (not archived). */
  browse(user: Viewer): Channel[] {
    return this.db
      .all<ChannelRow>("SELECT * FROM channels WHERE kind = 'channel' AND is_private = 0 AND archived_at IS NULL ORDER BY name")
      .map((r) => this.toDto(r, user.id));
  }

  // ---- writes ------------------------------------------------------------

  /** Validate that each member exists and the creator may add it. Returns normalized refs. */
  private checkMembers(members: MemberRef[], actor: Viewer): MemberRef[] {
    const out = dedupe(members);
    for (const m of out) {
      if (m.type === "user") {
        const u = this.users.get(m.id);
        if (!u || u.disabled_at) throw badRequest("One of the people you picked doesn't exist or has been deactivated.", "unknown_member");
      } else if (m.type === "agent") {
        const a = this.agents.get(m.id);
        if (!a || !this.agents.isVisibleTo(a, actor.id)) {
          throw badRequest("One of the agents you picked doesn't exist or isn't shared with you.", "unknown_member");
        }
      } else {
        throw badRequest("Members must be people or agents.", "invalid_member");
      }
    }
    return out;
  }

  /** Create without permission checks (seeding, internal use). */
  createRaw(opts: CreateChannelOptions): ChannelRow {
    const id = newId();
    const now = nowIso();
    const members = dedupe(opts.members);
    const key = opts.kind === "channel" ? null : memberKey(members);
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO channels (id, kind, name, topic, is_private, created_by, created_at, member_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        opts.kind,
        opts.name ?? null,
        opts.topic ?? "",
        bool(opts.kind === "channel" ? Boolean(opts.isPrivate) : true),
        opts.createdBy,
        now,
        key,
      );
      for (const m of members) {
        const role = m.type === "user" && m.id === opts.createdBy && opts.kind === "channel" ? "owner" : "member";
        this.insertMember(id, m, role, now);
      }
    });
    return this.getRow(id)!;
  }

  private insertMember(channelId: string, m: MemberRef, role: "owner" | "member", at = nowIso()): void {
    // New members start with everything before now marked read.
    const lastRead = this.db.get<{ id: string | null }>("SELECT MAX(id) AS id FROM messages WHERE channel_id = ?", channelId)?.id ?? null;
    this.db.run(
      `INSERT OR IGNORE INTO channel_members (channel_id, member_type, member_id, role, joined_at, last_read_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      channelId,
      m.type,
      m.id,
      role,
      at,
      lastRead,
    );
  }

  /** Create a channel, DM or group chat. An existing DM/group with the same members is returned instead. */
  create(actor: Viewer, input: ChannelInput): { channel: Channel; created: boolean } {
    const me: MemberRef = { type: "user", id: actor.id };
    const members = this.checkMembers([me, ...(input.members ?? [])], actor);
    if (input.kind === "dm" || input.kind === "group") {
      if (input.kind === "dm" && members.length > 2) {
        throw badRequest("A direct message is between you and one other person or agent. Start a group chat for more.", "too_many_members");
      }
      if (input.kind === "group" && members.length < 3) {
        throw badRequest("A group chat needs at least two other members. Start a direct message instead.", "too_few_members");
      }
      const existing = this.db.get<ChannelRow>("SELECT * FROM channels WHERE member_key = ?", memberKey(members));
      if (existing) return { channel: this.toDto(existing, actor.id), created: false };
      const row = this.createRaw({
        kind: input.kind,
        name: input.kind === "group" ? input.name?.trim() || null : null,
        topic: input.topic?.trim() ?? "",
        createdBy: actor.id,
        members,
      });
      this.notifyCreated(row);
      return { channel: this.toDto(row, actor.id), created: true };
    }
    if (input.kind !== "channel") throw badRequest('kind must be "channel", "dm" or "group".');
    const name = normalizeChannelName(input.name ?? "");
    if (!CHANNEL_NAME_PATTERN.test(name)) {
      throw badRequest("Channel names use lowercase letters, numbers, dashes and underscores (up to 80).", "invalid_channel_name");
    }
    if (this.findByName(name)) throw conflict(`A channel named #${name} already exists. Pick another name.`, "channel_name_taken");
    const row = this.createRaw({
      kind: "channel",
      name,
      topic: input.topic?.trim() ?? "",
      isPrivate: Boolean(input.isPrivate),
      createdBy: actor.id,
      members,
    });
    this.notifyCreated(row);
    return { channel: this.toDto(row, actor.id), created: true };
  }

  /** Channel owners, workspace admins (public channels or ones they're in) and any member of a group chat. */
  canManage(row: ChannelRow, actor: Viewer): boolean {
    const member = this.memberRow(row.id, { type: "user", id: actor.id });
    if (row.kind === "dm") return false;
    if (row.kind === "group") return Boolean(member);
    if (member?.role === "owner") return true;
    return isAdmin(actor) && (!row.is_private || Boolean(member));
  }

  update(actor: Viewer, id: string, patch: { name?: string; topic?: string; isPrivate?: boolean; archived?: boolean }): Channel {
    const row = this.requireViewable(id, actor);
    const topicOnly = patch.name === undefined && patch.isPrivate === undefined && patch.archived === undefined;
    const isMember = this.isMember(id, { type: "user", id: actor.id });
    // Any member may change the topic (including in a DM); everything else needs manage rights.
    if (!(topicOnly && isMember) && !this.canManage(row, actor)) {
      throw forbidden("Only the channel's owner or a workspace admin can change this.", "cannot_manage_channel");
    }
    let name = row.name;
    if (patch.name !== undefined) {
      if (row.kind === "dm") throw badRequest("Direct messages don't have names.");
      if (row.kind === "channel") {
        name = normalizeChannelName(patch.name);
        if (!CHANNEL_NAME_PATTERN.test(name)) {
          throw badRequest("Channel names use lowercase letters, numbers, dashes and underscores (up to 80).", "invalid_channel_name");
        }
        const other = this.findByName(name);
        if (other && other.id !== id) throw conflict(`A channel named #${name} already exists. Pick another name.`, "channel_name_taken");
      } else {
        name = patch.name.trim() || null;
      }
    }
    if (patch.isPrivate !== undefined && row.kind !== "channel") throw badRequest("Only channels can be public or private.");
    const archivedAt = patch.archived === undefined ? row.archived_at : patch.archived ? (row.archived_at ?? nowIso()) : null;
    this.db.run(
      "UPDATE channels SET name = ?, topic = ?, is_private = ?, archived_at = ? WHERE id = ?",
      name,
      patch.topic !== undefined ? patch.topic.trim().slice(0, 500) : row.topic,
      patch.isPrivate !== undefined ? bool(patch.isPrivate) : row.is_private,
      archivedAt,
      id,
    );
    const updated = this.getRow(id)!;
    this.notifyUpdated(updated);
    return this.toDto(updated, actor.id);
  }

  addMembers(actor: Viewer, id: string, refs: MemberRef[]): Channel {
    const row = this.requireMember(id, actor);
    if (row.kind === "dm") throw badRequest("You can't add people to a direct message. Start a group chat instead.", "dm_members_fixed");
    if (row.archived_at) throw conflict("This channel is archived. Unarchive it first.", "channel_archived");
    const members = this.checkMembers(refs, actor);
    const added = members.filter((m) => !this.isMember(id, m));
    if (added.length === 0) return this.toDto(row, actor.id);
    this.db.transaction(() => {
      for (const m of added) this.insertMember(id, m, "member");
      if (row.kind === "group") this.refreshMemberKey(id);
    });
    this.afterMembershipChange(id, added, []);
    return this.toDto(this.getRow(id)!, actor.id);
  }

  /** Add members without permission checks (new accounts joining #general, internal use). */
  addMembersRaw(id: string, refs: MemberRef[]): void {
    const added = dedupe(refs).filter((m) => !this.isMember(id, m));
    if (added.length === 0) return;
    this.db.transaction(() => {
      for (const m of added) this.insertMember(id, m, "member");
    });
    this.afterMembershipChange(id, added, []);
  }

  removeMember(actor: Viewer, id: string, ref: MemberRef): Channel | null {
    const row = this.requireViewable(id, actor);
    const self = ref.type === "user" && ref.id === actor.id;
    if (row.kind === "dm") throw badRequest("You can't remove members from a direct message.", "dm_members_fixed");
    if (!self && !this.canManage(row, actor)) {
      throw forbidden("Only the channel's owner or a workspace admin can remove members.", "cannot_manage_channel");
    }
    if (!this.isMember(id, ref)) throw notFound("That member isn't in this conversation.", "member_not_found");
    this.db.transaction(() => {
      this.db.run(
        "DELETE FROM channel_members WHERE channel_id = ? AND member_type = ? AND member_id = ?",
        id,
        ref.type,
        ref.id,
      );
      if (row.kind === "group") this.refreshMemberKey(id);
    });
    this.afterMembershipChange(id, [], [ref]);
    return self ? null : this.toDto(this.getRow(id)!, actor.id);
  }

  join(actor: Viewer, id: string): Channel {
    const row = this.requireViewable(id, actor);
    const me: MemberRef = { type: "user", id: actor.id };
    if (this.isMember(id, me)) return this.toDto(row, actor.id);
    if (row.kind !== "channel" || row.is_private) throw forbidden("Ask a member to add you to this conversation.", "cannot_join");
    if (row.archived_at) throw conflict("This channel is archived.", "channel_archived");
    this.insertMember(id, me, "member");
    this.afterMembershipChange(id, [me], []);
    return this.toDto(row, actor.id);
  }

  leave(actor: Viewer, id: string): void {
    const row = this.requireViewable(id, actor);
    if (row.kind === "dm") throw badRequest("You can't leave a direct message.", "cannot_leave_dm");
    this.removeMember(actor, id, { type: "user", id: actor.id });
  }

  /** Move the person's read marker forward to messageId (never backwards). */
  markRead(actor: Viewer, id: string, messageId: string): Channel {
    const row = this.requireMember(id, actor);
    const msg = this.db.get<{ id: string }>("SELECT id FROM messages WHERE id = ? AND channel_id = ?", messageId, id);
    if (!msg) throw notFound("That message isn't in this conversation.", "message_not_found");
    this.setReadMarker(id, actor.id, messageId);
    const dto = this.toDto(row, actor.id);
    this.hub.toUser(actor.id, { type: "channel.updated", channel: dto });
    return dto;
  }

  setReadMarker(channelId: string, userId: string, messageId: string): void {
    this.db.run(
      `UPDATE channel_members SET last_read_id = ?
       WHERE channel_id = ? AND member_type = 'user' AND member_id = ? AND (last_read_id IS NULL OR last_read_id < ?)`,
      messageId,
      channelId,
      userId,
      messageId,
    );
  }

  /** After a group's members change, point member_key at the new set (or clear it if another group has that set). */
  private refreshMemberKey(id: string): void {
    const key = memberKey(this.memberRows(id).map((m) => ({ type: m.member_type, id: m.member_id })));
    const clash = this.db.get<{ id: string }>("SELECT id FROM channels WHERE member_key = ? AND id != ?", key, id);
    this.db.run("UPDATE channels SET member_key = ? WHERE id = ?", clash ? null : key, id);
  }

  // ---- realtime ----------------------------------------------------------

  notifyCreated(row: ChannelRow): void {
    for (const userId of this.channelUserIds(row.id)) this.hub.toUser(userId, { type: "channel.created", channel: this.toDto(row, userId) });
  }

  notifyUpdated(row: ChannelRow, exceptUserIds: string[] = []): void {
    for (const userId of this.channelUserIds(row.id)) {
      if (!exceptUserIds.includes(userId)) this.hub.toUser(userId, { type: "channel.updated", channel: this.toDto(row, userId) });
    }
  }

  private afterMembershipChange(id: string, added: MemberRef[], removed: MemberRef[]): void {
    const row = this.getRow(id)!;
    const addedUsers = added.filter((m) => m.type === "user").map((m) => m.id);
    for (const userId of addedUsers) this.hub.toUser(userId, { type: "channel.created", channel: this.toDto(row, userId) });
    for (const m of removed) if (m.type === "user") this.hub.toUser(m.id, { type: "channel.removed", channelId: id });
    this.notifyUpdated(row, addedUsers);
  }
}
