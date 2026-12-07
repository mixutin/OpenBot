/**
 * Types and constants shared by the OpenBot server, web client and desktop app.
 * The HTTP API and realtime events are described in docs/architecture.md.
 */

/** The latest Claude Opus model. New agents use it unless set otherwise. */
export const DEFAULT_MODEL = "claude-opus-5-5";

/** Models offered in the agent settings, newest/most capable first. */
export const MODEL_CHOICES: { id: string; label: string; note: string }[] = [
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", note: "Most capable Opus. Default." },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", note: "Fast and capable, lower cost." },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", note: "Fastest and cheapest." },
];

export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = (typeof EFFORT_LEVELS)[number];

/** Header every state-changing request must carry (CSRF guard). */
export const CSRF_HEADER = "x-requested-with";
export const CSRF_VALUE = "openbot";

export type Mode = "individual" | "enterprise";
export type Role = "owner" | "admin" | "member";
export type MemberType = "user" | "agent";
export type ChannelKind = "channel" | "dm" | "group";
export type AuthorType = "user" | "agent" | "system";
export type MessageStatus = "complete" | "streaming" | "error" | "stopped";
export type RuntimeKind = "docker" | "local";
export type AgentVisibility = "private" | "workspace";

/** Reference to a person or an agent. */
export interface MemberRef {
  type: MemberType;
  id: string;
}

export interface User {
  id: string;
  email: string;
  name: string;
  /** Mention handle without "@", lowercase, unique across people and agents. */
  handle: string;
  role: Role;
  title: string;
  /** E.164 phone number, e.g. +358401234567. Only visible to the user and admins. */
  phone?: string;
  avatarColor: string;
  createdAt: string;
  disabled: boolean;
  online?: boolean;
}

export interface AgentCapabilities {
  /** Full Linux desktop with a browser the agent can see and control (Docker runtime only). */
  desktop: boolean;
  /** Web search and page fetching. */
  web: boolean;
  /** Shell commands and file editing inside its environment. */
  shell: boolean;
  /** Can phone workspace members (needs phone set up). */
  phone: boolean;
  /**
   * Local runtime only, individual mode only: run on the host with the user's full permissions
   * instead of a sandboxed folder. Off by default.
   */
  fullAccess?: boolean;
  /** With fullAccess: may run sudo using the user's stored sudo password. */
  sudo?: boolean;
}

export type ConnectorPlatform = "discord" | "telegram" | "slack";

/** An outside chat app (bot) connected to an agent so other people can talk to it there. */
export interface AgentConnector {
  id: string;
  agentId: string;
  platform: ConnectorPlatform;
  enabled: boolean;
  /** Secrets (tokens) are write-only; this says whether they are set. */
  configured: boolean;
  status: "stopped" | "connecting" | "connected" | "error";
  detail?: string;
  /** Non-secret settings, e.g. who may talk to the bot. */
  config: ConnectorConfig;
  createdAt: string;
}

/** Non-secret connector settings. */
export interface ConnectorConfig {
  /**
   * Only these platform user IDs (e.g. Discord user IDs) may talk to the bot.
   * Messages from anyone else are ignored. Empty or missing: everyone in the
   * allowed channels may talk to it.
   */
  allowedUserIds?: string[];
  /** Only answer in these channel/chat IDs. Empty or missing: any channel the bot can see. */
  allowedChannelIds?: string[];
  /** Claude model the agent uses for conversations from this bot. Missing: the agent's own model. */
  model?: string;
  /** Answer only when mentioned in group channels (DMs are always answered). Default true. */
  requireMention?: boolean;
  [key: string]: unknown;
}

export interface AgentConnectorInput {
  platform: ConnectorPlatform;
  enabled?: boolean;
  /** discord/telegram: { token }, slack: { botToken, appToken }. Write-only. */
  secrets?: Record<string, string>;
  config?: ConnectorConfig;
}

export interface SudoStatus {
  set: boolean;
  /** "ask": every sudo use needs your approval in the chat. "auto": agents with sudo use it without asking. */
  policy: "ask" | "auto";
  updatedAt: string | null;
}

export type AgentStatus = "idle" | "starting" | "working" | "stopped" | "error";

export interface Agent {
  id: string;
  name: string;
  /** Mention handle without "@", lowercase, e.g. "openbot". */
  handle: string;
  title: string;
  avatarColor: string;
  ownerId: string;
  visibility: AgentVisibility;
  model: string;
  effort: EffortLevel;
  /** Extra personality and job instructions written by the owner. */
  instructions: string;
  runtime: RuntimeKind;
  capabilities: AgentCapabilities;
  status: AgentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface AgentInput {
  name: string;
  handle?: string;
  title?: string;
  avatarColor?: string;
  visibility?: AgentVisibility;
  model?: string;
  effort?: EffortLevel;
  instructions?: string;
  runtime?: RuntimeKind;
  capabilities?: Partial<AgentCapabilities>;
}

export type McpTransport = "stdio" | "http" | "sse";

export interface McpServer {
  id: string;
  agentId: string;
  name: string;
  transport: McpTransport;
  /** stdio: command + args run inside the agent's environment. http/sse: url. */
  command?: string;
  args?: string[];
  url?: string;
  /** Names of env vars / headers that are set. Values are write-only and never returned. */
  envKeys: string[];
  headerKeys: string[];
  enabled: boolean;
  createdAt: string;
}

export interface McpServerInput {
  name: string;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  enabled?: boolean;
}

export interface RuntimeInfo {
  kind: RuntimeKind;
  state: "missing" | "stopped" | "starting" | "running" | "error";
  /** True when a live desktop can be opened. */
  desktop: boolean;
  detail?: string;
}

export interface ChannelMember extends MemberRef {
  role: "owner" | "member";
  joinedAt: string;
}

export interface Channel {
  id: string;
  kind: ChannelKind;
  /** Null for DMs and unnamed group chats; clients build a name from members. */
  name: string | null;
  topic: string;
  isPrivate: boolean;
  createdBy: string;
  createdAt: string;
  archived: boolean;
  members: ChannelMember[];
  /** For the current user. */
  unreadCount: number;
  mentionCount: number;
  lastMessageAt: string | null;
  lastReadId: string | null;
}

export interface ChannelInput {
  kind: ChannelKind;
  name?: string;
  topic?: string;
  isPrivate?: boolean;
  /** Other members; the creator is always added. */
  members?: MemberRef[];
}

/** One step an agent took while working, shown under its reply. */
export interface AgentActivity {
  id: string;
  kind: "thinking" | "tool" | "search" | "fetch" | "shell" | "file" | "desktop" | "mcp" | "message" | "call" | "approval" | "error";
  label: string;
  detail?: string;
  at: string;
}

export interface MessageMetadata {
  mentions?: MemberRef[];
  activity?: AgentActivity[];
  costUsd?: number;
  durationMs?: number;
  error?: string;
  /** Id of the agent run that produced this message. */
  runId?: string;
  /** Approval card shown in the message. */
  approvalId?: string;
  /** The approval as last known (kept up to date when someone decides). */
  approval?: Approval;
}

export interface Message {
  id: string;
  channelId: string;
  threadRootId: string | null;
  author: { type: AuthorType; id: string };
  text: string;
  status: MessageStatus;
  metadata: MessageMetadata;
  createdAt: string;
  editedAt: string | null;
  deleted: boolean;
  /** Only on thread roots. */
  replyCount?: number;
  lastReplyAt?: string | null;
}

export interface Approval {
  id: string;
  agentId: string;
  channelId: string;
  tool: string;
  /** Short human summary of what the agent wants to do. */
  summary: string;
  input: unknown;
  status: "pending" | "allowed" | "denied" | "expired";
  decidedBy: string | null;
  createdAt: string;
}

export interface Invite {
  id: string;
  email: string | null;
  role: Role;
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  acceptedAt: string | null;
  /** Only returned once, when the invite is created. */
  url?: string;
}

export interface UsageRow {
  day: string;
  userId: string | null;
  agentId: string | null;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  requests: number;
  costUsd: number;
}

export interface PhoneCall {
  id: string;
  agentId: string;
  userId: string | null;
  direction: "outbound" | "inbound";
  number: string;
  status: "queued" | "ringing" | "in-progress" | "completed" | "failed" | "no-answer" | "busy";
  reason: string;
  transcript: { speaker: "agent" | "person"; text: string; at: string }[];
  startedAt: string;
  endedAt: string | null;
  costUsd: number | null;
}

export interface Features {
  /** Docker is reachable, so agents can get full desktops. */
  docker: boolean;
  /** A telephony provider is configured. */
  phone: boolean;
  /** An Anthropic API key is configured. */
  anthropicKey: boolean;
}

export interface Bootstrap {
  mode: Mode;
  workspaceName: string;
  /** Enterprise mode with no users yet: show the first-run setup screen. */
  setupRequired: boolean;
  user: User | null;
  features: Features;
  version: string;
}

export interface Settings {
  workspaceName: string;
  defaultModel: string;
  /** Max agent-to-agent replies triggered by one human message. */
  agentHopLimit: number;
  anthropicKeySet: boolean;
  phone: {
    provider: "none" | "twilio" | "telnyx";
    number: string;
    /** Credentials are write-only; this says whether they are set. */
    configured: boolean;
  };
}

export interface SettingsInput {
  workspaceName?: string;
  defaultModel?: string;
  agentHopLimit?: number;
  /** Write-only. Empty string clears it. */
  anthropicApiKey?: string;
  phone?: {
    provider?: "none" | "twilio" | "telnyx";
    number?: string;
    accountSid?: string;
    authToken?: string;
    apiKey?: string;
  };
}

/* ---- Request and response bodies (see "Request and response shapes" in docs/architecture.md) ---- */

/** Response of endpoints that only confirm success (logout, delete, leave, ...). */
export interface OkResponse {
  ok: true;
}

/** POST /api/auth/login. Responds with the signed-in User and sets the session cookie. */
export interface LoginInput {
  email: string;
  password: string;
}

/** POST /api/setup (enterprise first run). Responds with the owner User and signs them in. */
export interface SetupInput {
  workspaceName: string;
  name: string;
  email: string;
  /** At least 8 characters. */
  password: string;
}

/** POST /api/invites. Only the owner can invite admins. Responds with an Invite including `url`. */
export interface InviteInput {
  /** Optional: lock the invite to this email. */
  email?: string;
  role?: "member" | "admin";
}

/** GET /api/invites/token/:token: what the invite page shows. */
export interface InvitePreview {
  workspaceName: string;
  email: string | null;
  role: Role;
  expiresAt: string;
}

/** POST /api/invites/token/:token/accept. Responds with the new User and signs them in. */
export interface InviteAcceptInput {
  name: string;
  /** Required unless the invite is locked to an email. */
  email?: string;
  password: string;
  handle?: string;
}

/** PATCH /api/users/me. Responds with the updated User. */
export interface ProfileInput {
  name?: string;
  handle?: string;
  title?: string;
  /** E.164, or "" to remove. */
  phone?: string;
  avatarColor?: string;
  /** Required with newPassword in enterprise mode. */
  currentPassword?: string;
  newPassword?: string;
}

/** PATCH /api/users/:id (admins; only the owner changes roles). Responds with the updated User. */
export interface UserAdminInput {
  role?: "admin" | "member";
  disabled?: boolean;
  title?: string;
}

/** PATCH /api/channels/:id. Responds with the updated Channel. */
export interface ChannelPatch {
  name?: string;
  topic?: string;
  isPrivate?: boolean;
  archived?: boolean;
}

/** POST /api/channels/:id/messages. Responds (201) with the stored Message. */
export interface MessageInput {
  text: string;
  /** Reply in the thread of this top-level message. */
  threadRootId?: string | null;
}

export interface ApiErrorBody {
  error: { code: string; message: string };
}

/** Events the server pushes over the realtime WebSocket. */
export type ServerEvent =
  | { type: "hello"; user: User; serverTime: string }
  | { type: "message.created"; message: Message }
  | { type: "message.updated"; message: Message }
  | { type: "message.deleted"; channelId: string; messageId: string }
  | { type: "message.stream"; channelId: string; messageId: string; delta: string }
  | { type: "agent.activity"; channelId: string; messageId: string; agentId: string; activity: AgentActivity }
  | { type: "agent.status"; agentId: string; status: AgentStatus; runtime?: RuntimeInfo }
  | { type: "channel.created"; channel: Channel }
  | { type: "channel.updated"; channel: Channel }
  | { type: "channel.removed"; channelId: string }
  | { type: "member.updated"; member: { type: "user"; user: User } | { type: "agent"; agent: Agent } }
  | { type: "typing"; channelId: string; member: MemberRef }
  | { type: "presence"; userId: string; online: boolean }
  | { type: "approval.requested"; approval: Approval }
  | { type: "approval.resolved"; approval: Approval }
  | { type: "call.updated"; call: PhoneCall }
  | { type: "connector.updated"; connector: AgentConnector }
  | { type: "connector.removed"; agentId: string; connectorId: string };

/** Events the client sends over the realtime WebSocket. */
export type ClientEvent = { type: "typing"; channelId: string } | { type: "ping" };

/** Avatar colors of the design system; the server assigns them and the agent dialog offers them. */
export const AVATAR_COLORS = ["#5B7FA6", "#4F8A78", "#B07D4F", "#8D6AA8", "#3E8C9A", "#A8925A", "#A86A72", "#6B7480"] as const;

/** Lowercase handle from a display name: "Research Bot" -> "research-bot". */
export function toHandle(name: string): string {
  return (
    name
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "agent"
  );
}

/** Find @handles in message text. Returns lowercase handles without "@". */
export function extractMentions(text: string): string[] {
  const out = new Set<string>();
  const re = /(^|[^\w@])@([a-z0-9][a-z0-9._-]{0,31})/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) out.add(m[2]!.toLowerCase().replace(/[._-]+$/, ""));
  return [...out];
}
