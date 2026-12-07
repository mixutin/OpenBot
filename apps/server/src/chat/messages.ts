/**
 * Messages: posting, history, threads, edits, deletes, and the functions the
 * agent orchestrator uses to create and stream agent replies.
 */
import type { AgentActivity, Message, MessageMetadata, MessageStatus } from "@openbot/shared";
import type { AgentStore } from "../agents/store.js";
import type { Db } from "../db/index.js";
import { nowIso, parseJson } from "../db/index.js";
import type { Bus } from "../lib/bus.js";
import { badRequest, conflict, forbidden, notFound } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import type { RealtimeHub } from "../realtime/hub.js";
import { isAdmin, type UserRow } from "../users/store.js";
import type { ChannelService } from "./channels.js";
import { resolveMentions } from "./mentions.js";
import type { MessageRow } from "./types.js";

export const MAX_MESSAGE_LENGTH = 40_000;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

type Viewer = Pick<UserRow, "id" | "role">;

/** Thread roots carry their reply count and last reply time. */
const SELECT = `
  SELECT m.*,
    CASE WHEN m.thread_root_id IS NULL THEN
      (SELECT COUNT(*) FROM messages r WHERE r.thread_root_id = m.id AND r.deleted_at IS NULL) END AS reply_count,
    CASE WHEN m.thread_root_id IS NULL THEN
      (SELECT MAX(r.created_at) FROM messages r WHERE r.thread_root_id = m.id AND r.deleted_at IS NULL) END AS last_reply_at
  FROM messages m`;

export function messageToDto(row: MessageRow): Message {
  const deleted = row.deleted_at !== null;
  const msg: Message = {
    id: row.id,
    channelId: row.channel_id,
    threadRootId: row.thread_root_id,
    author: { type: row.author_type, id: row.author_id },
    text: deleted ? "" : row.text,
    status: row.status,
    metadata: deleted ? {} : parseJson<MessageMetadata>(row.metadata, {}),
    createdAt: row.created_at,
    editedAt: row.edited_at,
    deleted,
  };
  if (row.thread_root_id === null) {
    msg.replyCount = row.reply_count ?? 0;
    msg.lastReplyAt = row.last_reply_at ?? null;
  }
  return msg;
}

export interface HistoryQuery {
  before?: string;
  limit?: number;
  thread?: string;
}

export interface MessagePatch {
  text?: string;
  status?: MessageStatus;
  /** Shallow-merged into the existing metadata. */
  metadata?: Partial<MessageMetadata>;
}

function cleanText(text: string): string {
  const trimmed = text.replace(/^\s*\n|\s+$/g, "");
  if (!trimmed.trim()) throw badRequest("Write a message before sending.", "empty_message");
  if (trimmed.length > MAX_MESSAGE_LENGTH) {
    throw badRequest(`Messages can be up to ${MAX_MESSAGE_LENGTH.toLocaleString("en")} characters. Split it into several messages.`, "message_too_long");
  }
  return trimmed;
}

export class MessageService {
  constructor(
    private readonly db: Db,
    private readonly hub: RealtimeHub,
    private readonly bus: Bus,
    private readonly channels: ChannelService,
    private readonly agents: AgentStore,
  ) {}

  getRow(id: string): MessageRow | undefined {
    return this.db.get<MessageRow>(`${SELECT} WHERE m.id = ?`, id);
  }

  get(id: string): Message | undefined {
    const row = this.getRow(id);
    return row ? messageToDto(row) : undefined;
  }

  /** A message the viewer may see. */
  getForViewer(viewer: Viewer, id: string): Message {
    const row = this.getRow(id);
    if (!row) throw notFound("This message doesn't exist.", "message_not_found");
    this.channels.requireViewable(row.channel_id, viewer);
    return messageToDto(row);
  }

  /**
   * History, oldest first. Without `thread`: top-level messages; with it: that
   * thread's replies. `before` is an exclusive message id cursor. Deleted
   * messages are left out, except thread roots that still have replies.
   */
  list(viewer: Viewer, channelId: string, q: HistoryQuery = {}): Message[] {
    this.channels.requireViewable(channelId, viewer);
    const limit = Math.min(Math.max(Math.trunc(q.limit ?? DEFAULT_PAGE_SIZE), 1), MAX_PAGE_SIZE);
    const where = ["m.channel_id = $channel"];
    const params: Record<string, string | number> = { channel: channelId, limit };
    if (q.thread) {
      where.push("m.thread_root_id = $thread", "m.deleted_at IS NULL");
      params.thread = q.thread;
    } else {
      where.push(
        "m.thread_root_id IS NULL",
        "(m.deleted_at IS NULL OR EXISTS (SELECT 1 FROM messages r WHERE r.thread_root_id = m.id AND r.deleted_at IS NULL))",
      );
    }
    if (q.before) {
      where.push("m.id < $before");
      params.before = q.before;
    }
    const rows = this.db.all<MessageRow>(`${SELECT} WHERE ${where.join(" AND ")} ORDER BY m.id DESC LIMIT $limit`, params);
    return rows.reverse().map(messageToDto);
  }

  private validThreadRoot(channelId: string, threadRootId: string): MessageRow {
    const root = this.getRow(threadRootId);
    if (!root || root.channel_id !== channelId || root.deleted_at) {
      throw badRequest("The message you're replying to doesn't exist in this conversation.", "invalid_thread");
    }
    if (root.thread_root_id !== null) throw badRequest("Reply to the thread's first message, not to a reply.", "invalid_thread");
    return root;
  }

  private insert(row: Omit<MessageRow, "reply_count" | "last_reply_at">): Message {
    this.db.run(
      `INSERT INTO messages (id, channel_id, thread_root_id, author_type, author_id, text, status, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.channel_id,
      row.thread_root_id,
      row.author_type,
      row.author_id,
      row.text,
      row.status,
      row.metadata,
      row.created_at,
    );
    const message = this.get(row.id)!;
    this.hub.toChannel(row.channel_id, { type: "message.created", message });
    if (row.thread_root_id) this.broadcastUpdated(row.thread_root_id);
    return message;
  }

  private broadcastUpdated(id: string): Message | undefined {
    const message = this.get(id);
    if (message) this.hub.toChannel(message.channelId, { type: "message.updated", message });
    return message;
  }

  /** A person posts a message. Fires bus "message.created" so agents can react. */
  post(author: Viewer, channelId: string, input: { text: string; threadRootId?: string | null }): Message {
    const channel = this.channels.requireMember(channelId, author);
    if (channel.archived_at) throw conflict("This channel is archived. Unarchive it to post.", "channel_archived");
    const text = cleanText(input.text);
    const threadRootId = input.threadRootId || null;
    if (threadRootId) this.validThreadRoot(channelId, threadRootId);
    const mentions = resolveMentions(this.db, text);
    const message = this.insert({
      id: newId(),
      channel_id: channelId,
      thread_root_id: threadRootId,
      author_type: "user",
      author_id: author.id,
      text,
      status: "complete",
      metadata: JSON.stringify(mentions.length ? { mentions } : {}),
      created_at: nowIso(),
      edited_at: null,
      deleted_at: null,
    });
    this.channels.setReadMarker(channelId, author.id, message.id);
    this.bus.emit("message.created", { message, channel: this.channels.info(channel) });
    return message;
  }

  edit(actor: Viewer, id: string, text: string): Message {
    const row = this.getRow(id);
    if (!row || row.deleted_at) throw notFound("This message doesn't exist.", "message_not_found");
    this.channels.requireViewable(row.channel_id, actor);
    if (row.author_type !== "user" || row.author_id !== actor.id) throw forbidden("You can only edit your own messages.", "not_author");
    const clean = cleanText(text);
    const metadata = { ...parseJson<MessageMetadata>(row.metadata, {}) };
    const mentions = resolveMentions(this.db, clean);
    if (mentions.length) metadata.mentions = mentions;
    else delete metadata.mentions;
    this.db.run("UPDATE messages SET text = ?, metadata = ?, edited_at = ? WHERE id = ?", clean, JSON.stringify(metadata), nowIso(), id);
    const message = this.broadcastUpdated(id)!;
    this.bus.emit("message.updated", { message });
    return message;
  }

  /** Authors delete their own messages; admins and an agent's owner may delete others. */
  delete(actor: Viewer, id: string): void {
    const row = this.getRow(id);
    if (!row || row.deleted_at) throw notFound("This message doesn't exist.", "message_not_found");
    this.channels.requireViewable(row.channel_id, actor);
    const own = row.author_type === "user" && row.author_id === actor.id;
    const agentOwner = row.author_type === "agent" && this.agents.get(row.author_id)?.ownerId === actor.id;
    if (!own && !agentOwner && !isAdmin(actor)) throw forbidden("You can only delete your own messages.", "not_author");
    this.db.run("UPDATE messages SET deleted_at = ?, text = '', metadata = '{}' WHERE id = ?", nowIso(), id);
    this.hub.toChannel(row.channel_id, { type: "message.deleted", channelId: row.channel_id, messageId: id });
    if (row.thread_root_id) this.broadcastUpdated(row.thread_root_id);
    this.bus.emit("message.deleted", { channelId: row.channel_id, messageId: id });
  }

  /**
   * Ask to stop an agent's streaming reply. The orchestrator listens for
   * bus "message.stop"; if nothing is listening, the message is marked stopped here.
   */
  stop(actor: Viewer, id: string): Message {
    const row = this.getRow(id);
    if (!row || row.deleted_at) throw notFound("This message doesn't exist.", "message_not_found");
    this.channels.requireMember(row.channel_id, actor);
    if (row.author_type !== "agent") throw badRequest("Only an agent's reply can be stopped.", "not_agent_message");
    if (row.status !== "streaming") return messageToDto(row);
    const message = messageToDto(row);
    if (this.bus.listenerCount("message.stop") > 0) {
      this.bus.emit("message.stop", { message, userId: actor.id });
      return this.get(id)!;
    }
    return this.updateMessage(id, { status: "stopped" });
  }

  // ---- for the agent orchestrator -----------------------------------------

  /** Create an agent's message (usually a "streaming" placeholder) and broadcast it. */
  createAgentMessage(
    channelId: string,
    agentId: string,
    threadRootId: string | null,
    status: MessageStatus = "streaming",
    text = "",
    metadata: MessageMetadata = {},
  ): Message {
    if (!this.channels.getRow(channelId)) throw new Error(`Channel ${channelId} not found`);
    if (threadRootId) this.validThreadRoot(channelId, threadRootId);
    const mentions = text ? resolveMentions(this.db, text) : [];
    return this.insert({
      id: newId(),
      channel_id: channelId,
      thread_root_id: threadRootId,
      author_type: "agent",
      author_id: agentId,
      text,
      status,
      metadata: JSON.stringify(mentions.length && !metadata.mentions ? { ...metadata, mentions } : metadata),
      created_at: nowIso(),
      edited_at: null,
      deleted_at: null,
    });
  }

  /** A notice from OpenBot itself (e.g. "Ana added @research to the channel"). */
  createSystemMessage(channelId: string, text: string, threadRootId: string | null = null): Message {
    return this.insert({
      id: newId(),
      channel_id: channelId,
      thread_root_id: threadRootId,
      author_type: "system",
      author_id: "openbot",
      text,
      status: "complete",
      metadata: "{}",
      created_at: nowIso(),
      edited_at: null,
      deleted_at: null,
    });
  }

  /**
   * Change a message (typically an agent reply finishing) and broadcast
   * message.updated. Metadata is shallow-merged. When text changes and no
   * mentions are given, mentions are re-resolved from the new text.
   */
  updateMessage(id: string, patch: MessagePatch): Message {
    const row = this.getRow(id);
    if (!row) throw new Error(`Message ${id} not found`);
    const metadata: MessageMetadata = { ...parseJson<MessageMetadata>(row.metadata, {}), ...patch.metadata };
    const text = patch.text ?? row.text;
    if (patch.text !== undefined && !patch.metadata?.mentions) {
      const mentions = resolveMentions(this.db, text);
      if (mentions.length) metadata.mentions = mentions;
      else delete metadata.mentions;
    }
    this.db.run(
      "UPDATE messages SET text = ?, status = ?, metadata = ? WHERE id = ?",
      text,
      patch.status ?? row.status,
      JSON.stringify(metadata),
      id,
    );
    const message = this.broadcastUpdated(id)!;
    this.bus.emit("message.updated", { message });
    return message;
  }

  /** Push a streamed text delta of an agent reply to the channel's members (not stored). */
  broadcastStream(channelId: string, messageId: string, delta: string): void {
    this.hub.toChannel(channelId, { type: "message.stream", channelId, messageId, delta });
  }

  /** Push one step of an agent's work to the channel's members (not stored; store it with updateMessage). */
  broadcastActivity(channelId: string, messageId: string, agentId: string, activity: AgentActivity): void {
    this.hub.toChannel(channelId, { type: "agent.activity", channelId, messageId, agentId, activity });
  }
}
