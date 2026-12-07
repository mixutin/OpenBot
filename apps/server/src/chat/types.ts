/** Internal chat row types and the channel shape passed to other modules. */
import type { AuthorType, Channel, ChannelKind, ChannelMember, MemberType, MessageStatus } from "@openbot/shared";

export interface ChannelRow {
  id: string;
  kind: ChannelKind;
  name: string | null;
  topic: string;
  is_private: number;
  created_by: string;
  created_at: string;
  archived_at: string | null;
  member_key: string | null;
}

export interface MemberRow {
  channel_id: string;
  member_type: MemberType;
  member_id: string;
  role: "owner" | "member";
  joined_at: string;
  last_read_id: string | null;
}

export interface MessageRow {
  id: string;
  channel_id: string;
  thread_root_id: string | null;
  author_type: AuthorType;
  author_id: string;
  text: string;
  status: MessageStatus;
  metadata: string;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
  reply_count?: number | null;
  last_reply_at?: string | null;
}

/** A channel without the per-viewer fields (unread counts, read marker). */
export type ChannelInfo = Omit<Channel, "unreadCount" | "mentionCount" | "lastMessageAt" | "lastReadId">;

export function memberToDto(row: MemberRow): ChannelMember {
  return { type: row.member_type, id: row.member_id, role: row.role, joinedAt: row.joined_at };
}
