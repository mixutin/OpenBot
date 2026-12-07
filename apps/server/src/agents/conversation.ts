/**
 * What an agent sees of a workspace conversation: the members, recent
 * messages with sender names, handles and times, and the turn prompt for one
 * run. In a resumed Claude session only the messages it hasn't seen are sent.
 */
import type { Agent, MessageMetadata } from "@openbot/shared";
import type { ServerContext } from "../context.js";
import type { ChannelRow, MessageRow } from "../chat/types.js";
import { parseJson } from "../db/index.js";

export const NEW_SESSION_HISTORY = 30;
const MAX_NEW_MESSAGES = 60;
const MAX_MESSAGE_CHARS = 6000;
const MAX_LISTED_MEMBERS = 60;

export interface MemberInfo {
  type: "user" | "agent";
  id: string;
  name: string;
  handle: string;
  /** People: owner/admin/member. */
  role?: string;
  title: string;
  hasPhone?: boolean;
}

interface Author {
  name: string;
  handle: string;
  kind: "person" | "agent" | "system";
}

/** "2026-12-07 10:31 UTC" */
export function chatTime(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export function channelLabel(row: Pick<ChannelRow, "kind" | "name">): string {
  if (row.kind === "dm") return "a direct message";
  if (row.kind === "group") return row.name ? `the group chat "${row.name}"` : "a group chat";
  return `#${row.name}`;
}

export class ConversationReader {
  private readonly authors = new Map<string, Author>();

  constructor(private readonly ctx: ServerContext) {}

  author(type: MessageRow["author_type"], id: string): Author {
    if (type === "system") return { name: "OpenBot", handle: "openbot-system", kind: "system" };
    const key = `${type}:${id}`;
    const cached = this.authors.get(key);
    if (cached) return cached;
    let author: Author;
    if (type === "user") {
      const u = this.ctx.users.get(id);
      author = { name: u?.name ?? "Former member", handle: u?.handle ?? "unknown", kind: "person" };
    } else {
      // Deleted agents keep their name in old messages.
      const a = this.ctx.db.get<{ name: string; handle: string }>("SELECT name, handle FROM agents WHERE id = ?", id);
      author = { name: a?.name ?? "Former agent", handle: a?.handle ?? "unknown", kind: "agent" };
    }
    this.authors.set(key, author);
    return author;
  }

  members(channelId: string): MemberInfo[] {
    const out: MemberInfo[] = [];
    for (const m of this.ctx.channels.memberRows(channelId)) {
      if (m.member_type === "user") {
        const u = this.ctx.users.get(m.member_id);
        if (!u || u.disabled_at) continue;
        out.push({ type: "user", id: u.id, name: u.name, handle: u.handle, role: u.role, title: u.title, hasPhone: Boolean(u.phone) });
      } else {
        const a = this.ctx.agents.get(m.member_id);
        if (a) out.push({ type: "agent", id: a.id, name: a.name, handle: a.handle, title: a.title });
      }
    }
    return out;
  }

  describeMember(m: MemberInfo, selfId?: string): string {
    const bits = [m.type === "user" ? "person" : "AI agent"];
    if (m.role && m.role !== "member") bits.push(m.role);
    if (m.title) bits.push(m.title);
    const you = m.type === "agent" && m.id === selfId ? " (you)" : "";
    return `${m.name} (@${m.handle})${you}: ${bits.join(", ")}`;
  }

  /** One line per message: "[time] Name (@handle, person): text". */
  formatMessage(row: MessageRow, selfId?: string, opts: { withId?: boolean } = {}): string {
    const a = this.author(row.author_type, row.author_id);
    const who = row.author_type === "agent" && row.author_id === selfId ? `You (@${a.handle})` : `${a.name} (@${a.handle}, ${a.kind})`;
    let text = row.text.trim();
    if (text.length > MAX_MESSAGE_CHARS) text = `${text.slice(0, MAX_MESSAGE_CHARS)}… [truncated]`;
    const meta = parseJson<MessageMetadata>(row.metadata, {});
    if (!text && meta.approvalId) text = "[approval request]";
    const id = opts.withId ? `${row.id} ` : "";
    return `${id}[${chatTime(row.created_at)}] ${who}: ${text}`;
  }

  /**
   * Messages of one conversation (top level, or one thread with its root first),
   * oldest first. `afterId` / `uptoId` bound the range; `limit` keeps the newest.
   */
  messages(channelId: string, threadRootId: string | null, opts: { afterId?: string | null; uptoId?: string; beforeId?: string; limit: number }): MessageRow[] {
    const where = ["channel_id = $c", "deleted_at IS NULL", "text != '' OR metadata LIKE '%approvalId%'"];
    const params: Record<string, string | number> = { c: channelId, limit: opts.limit };
    if (threadRootId) {
      where.push("(thread_root_id = $t OR id = $t)");
      params.t = threadRootId;
    } else {
      where.push("thread_root_id IS NULL");
    }
    if (opts.afterId) {
      where.push("id > $after");
      params.after = opts.afterId;
    }
    if (opts.uptoId) {
      where.push("id <= $upto");
      params.upto = opts.uptoId;
    }
    if (opts.beforeId) {
      where.push("id < $before");
      params.before = opts.beforeId;
    }
    const sql = `SELECT * FROM messages WHERE ${where.map((w) => `(${w})`).join(" AND ")} ORDER BY id DESC LIMIT $limit`;
    return this.ctx.db.all<MessageRow>(sql, params).reverse();
  }
}

export interface TurnInput {
  agent: Agent;
  channel: ChannelRow;
  threadRootId: string | null;
  /** The message that triggered this run. */
  triggerMessageId: string;
  /** Messages up to and including this id were already seen (resumed session); null for a new session. */
  seenUptoId: string | null;
  /** The run's own placeholder reply, left out of the history. */
  replyMessageId?: string;
  /** Agent-to-agent hand-off: how many hops so far and the limit. */
  handoff?: { fromAgentId: string; hops: number; limit: number };
}

/** The user turn for a workspace run. */
export function buildTurnPrompt(reader: ConversationReader, input: TurnInput): string {
  const { agent, channel, threadRootId } = input;
  const where = channelLabel(channel);
  const resumed = input.seenUptoId !== null;
  const rows = reader
    .messages(channel.id, threadRootId, {
      afterId: input.seenUptoId,
      limit: resumed ? MAX_NEW_MESSAGES : NEW_SESSION_HISTORY,
    })
    .filter((r) => {
      if (r.id === input.replyMessageId) return false;
      const own = r.author_type === "agent" && r.author_id === agent.id;
      // A resumed session already knows what it wrote itself.
      return !(own && (resumed || r.status === "streaming"));
    });
  if (threadRootId && !resumed && rows[0]?.id !== threadRootId) {
    const root = reader.messages(channel.id, threadRootId, { uptoId: threadRootId, limit: 1 })[0];
    if (root) rows.unshift(root);
  }

  const parts: string[] = [];
  if (!resumed) {
    const members = reader.members(channel.id);
    const listed = members.slice(0, MAX_LISTED_MEMBERS).map((m) => `- ${reader.describeMember(m, agent.id)}`);
    const more = members.length > listed.length ? `\n- …and ${members.length - listed.length} more (use list_members)` : "";
    const kind = channel.kind === "dm" ? "This is a direct message" : `You are in ${where}`;
    const topic = channel.topic ? ` Topic: ${channel.topic}.` : "";
    parts.push(`${kind}.${topic}\nMembers:\n${listed.join("\n")}${more}`);
  }
  if (threadRootId) parts.push("This conversation is a thread: the first message below is the one that started it.");

  const trigger = rows.find((r) => r.id === input.triggerMessageId) ?? reader.messages(channel.id, threadRootId, { uptoId: input.triggerMessageId, limit: 1 }).at(-1);
  const history = rows.map((r) => reader.formatMessage(r, agent.id));
  if (history.length) {
    parts.push(`${resumed ? "New messages since your last turn" : "Recent messages"}:\n${history.join("\n")}`);
  }

  let ask: string;
  if (input.handoff && trigger) {
    const from = reader.author("agent", input.handoff.fromAgentId);
    const left = input.handoff.limit - input.handoff.hops;
    ask = `${from.name} (@${from.handle}, an AI agent) mentioned you in their last message. Do what they asked, reply in this conversation, and only mention another agent if you really need it to act (${left} agent hand-off${left === 1 ? "" : "s"} left for this request).`;
  } else if (trigger && trigger.author_type === "user") {
    const from = reader.author("user", trigger.author_id);
    ask =
      channel.kind === "dm"
        ? `Reply to ${from.name}.`
        : `Reply to ${from.name} (@${from.handle}), who ${trigger.text.toLowerCase().includes(`@${agent.handle}`) ? "mentioned you" : "is talking with you in this thread"}.`;
  } else {
    ask = "Reply in this conversation.";
  }
  parts.push(ask);
  return parts.join("\n\n");
}
