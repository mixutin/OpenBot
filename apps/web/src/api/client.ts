import type {
  Agent,
  AgentConnector,
  AgentConnectorInput,
  AgentInput,
  Approval,
  Bootstrap,
  Channel,
  ChannelInput,
  Invite,
  InvitePreview,
  McpServer,
  McpServerInput,
  MemberRef,
  Message,
  PhoneCall,
  Role,
  RuntimeInfo,
  Settings,
  SettingsInput,
  SudoStatus,
  UsageRow,
  User,
} from "@openbot/shared";
import { transport } from "./transport";

export { ApiError } from "./transport";

function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  return transport().request(method, path, body) as Promise<T>;
}

/** Accepts either a bare array or an object wrapping it (`{ items }`, `{ <key> }`). */
function list<T>(data: unknown, key: string): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object") {
    const o = data as Record<string, unknown>;
    const v = o[key] ?? o.items;
    if (Array.isArray(v)) return v as T[];
  }
  return [];
}

/** Accepts either the resource itself or `{ <key>: resource }`. */
function one<T>(data: unknown, key: string): T {
  if (data && typeof data === "object" && key in (data as object)) {
    const v = (data as Record<string, unknown>)[key];
    if (v && typeof v === "object") return v as T;
  }
  return data as T;
}

export type InviteInfo = InvitePreview;

/** Call options stored under PATCH /api/settings/phone. "" clears a field. */
export interface PhoneOptions {
  inboundAgentId?: string;
  model?: string;
  language: string;
  ttsProvider?: string;
  voice?: string;
  transcriptionProvider?: string;
  speechModel?: string;
  maxCallMinutes: number;
  maxCallsPerAgentPerHour: number;
}

/** GET /api/settings/phone (admins). */
export interface PhoneSettings {
  configured: boolean;
  /** Why calls can't be placed, when configured is false. */
  reason: string | null;
  provider: "none" | "twilio" | "telnyx";
  number: string;
  publicUrl: string | null;
  webhooks: { voice: string; status: string } | null;
  options: PhoneOptions;
  help?: Partial<Record<keyof PhoneOptions, string>>;
}

export type PhoneOptionsPatch = Partial<Record<keyof PhoneOptions, string | number>>;

export interface CallInput {
  userId: string;
  reason: string;
  context?: string;
  channelId?: string;
}

export interface MessagePage {
  messages: Message[];
  hasMore: boolean;
}

const enc = encodeURIComponent;

export const api = {
  bootstrap: () => req<Bootstrap>("GET", "/api/bootstrap"),
  setup: (input: { workspaceName: string; name: string; email: string; password: string }) =>
    req<unknown>("POST", "/api/setup", input),
  login: (email: string, password: string) => req<unknown>("POST", "/api/auth/login", { email, password }),
  logout: () => req<unknown>("POST", "/api/auth/logout"),

  inviteInfo: async (token: string) => one<InviteInfo>(await req("GET", `/api/invites/token/${enc(token)}`), "invite"),
  acceptInvite: (token: string, input: { name: string; email: string; password: string }) =>
    req<unknown>("POST", `/api/invites/token/${enc(token)}/accept`, input),
  invites: async () => list<Invite>(await req("GET", "/api/invites"), "invites"),
  createInvite: async (input: { email?: string; role: Role }) => one<Invite>(await req("POST", "/api/invites", input), "invite"),
  revokeInvite: (id: string) => req<unknown>("DELETE", `/api/invites/${enc(id)}`),

  users: async () => list<User>(await req("GET", "/api/users"), "users"),
  updateMe: async (input: { name?: string; title?: string; phone?: string }) =>
    one<User>(await req("PATCH", "/api/users/me", input), "user"),
  updateUser: async (id: string, input: { role?: Role; disabled?: boolean }) =>
    one<User>(await req("PATCH", `/api/users/${enc(id)}`, input), "user"),

  channels: async () => list<Channel>(await req("GET", "/api/channels"), "channels"),
  browseChannels: async () => list<Channel>(await req("GET", "/api/channels/browse"), "channels"),
  createChannel: async (input: ChannelInput) => one<Channel>(await req("POST", "/api/channels", input), "channel"),
  updateChannel: async (id: string, input: { name?: string; topic?: string; isPrivate?: boolean }) =>
    one<Channel>(await req("PATCH", `/api/channels/${enc(id)}`, input), "channel"),
  addMembers: (id: string, members: MemberRef[]) => req<unknown>("POST", `/api/channels/${enc(id)}/members`, { members }),
  removeMember: (id: string, m: MemberRef) => req<unknown>("DELETE", `/api/channels/${enc(id)}/members/${m.type}/${enc(m.id)}`),
  joinChannel: async (id: string) => one<Channel>(await req("POST", `/api/channels/${enc(id)}/join`), "channel"),
  leaveChannel: (id: string) => req<unknown>("POST", `/api/channels/${enc(id)}/leave`),
  markRead: (id: string, messageId: string) => req<unknown>("POST", `/api/channels/${enc(id)}/read`, { messageId }),

  messages: async (channelId: string, opts: { before?: string; limit?: number; thread?: string } = {}): Promise<MessagePage> => {
    const limit = opts.limit ?? 50;
    const q = new URLSearchParams({ limit: String(limit) });
    if (opts.before) q.set("before", opts.before);
    if (opts.thread) q.set("thread", opts.thread);
    const data = await req<unknown>("GET", `/api/channels/${enc(channelId)}/messages?${q}`);
    const messages = list<Message>(data, "messages");
    const hasMore =
      data && typeof data === "object" && !Array.isArray(data) && typeof (data as MessagePage).hasMore === "boolean"
        ? (data as MessagePage).hasMore
        : messages.length >= limit;
    return { messages, hasMore };
  },
  postMessage: async (channelId: string, text: string, threadRootId?: string) =>
    one<Message>(await req("POST", `/api/channels/${enc(channelId)}/messages`, { text, threadRootId }), "message"),
  editMessage: async (id: string, text: string) => one<Message>(await req("PATCH", `/api/messages/${enc(id)}`, { text }), "message"),
  deleteMessage: (id: string) => req<unknown>("DELETE", `/api/messages/${enc(id)}`),
  stopMessage: (id: string) => req<unknown>("POST", `/api/messages/${enc(id)}/stop`),

  agents: async () => list<Agent>(await req("GET", "/api/agents"), "agents"),
  createAgent: async (input: AgentInput) => one<Agent>(await req("POST", "/api/agents", input), "agent"),
  updateAgent: async (id: string, input: Partial<AgentInput>) => one<Agent>(await req("PATCH", `/api/agents/${enc(id)}`, input), "agent"),
  deleteAgent: (id: string) => req<unknown>("DELETE", `/api/agents/${enc(id)}`),
  runtime: async (id: string) => one<RuntimeInfo>(await req("GET", `/api/agents/${enc(id)}/runtime`), "runtime"),
  runtimeAction: async (id: string, action: "start" | "stop" | "reset") =>
    one<RuntimeInfo>(await req("POST", `/api/agents/${enc(id)}/runtime/${action}`), "runtime"),
  mcpServers: async (id: string) => list<McpServer>(await req("GET", `/api/agents/${enc(id)}/mcp`), "servers"),
  createMcp: async (id: string, input: McpServerInput) => one<McpServer>(await req("POST", `/api/agents/${enc(id)}/mcp`, input), "server"),
  updateMcp: async (id: string, mcpId: string, input: Partial<McpServerInput>) =>
    one<McpServer>(await req("PATCH", `/api/agents/${enc(id)}/mcp/${enc(mcpId)}`, input), "server"),
  deleteMcp: (id: string, mcpId: string) => req<unknown>("DELETE", `/api/agents/${enc(id)}/mcp/${enc(mcpId)}`),

  connectors: async (agentId: string) => list<AgentConnector>(await req("GET", `/api/agents/${enc(agentId)}/connectors`), "connectors"),
  createConnector: async (agentId: string, input: AgentConnectorInput) =>
    one<AgentConnector>(await req("POST", `/api/agents/${enc(agentId)}/connectors`, input), "connector"),
  updateConnector: async (agentId: string, connectorId: string, input: Record<string, unknown>) =>
    one<AgentConnector>(await req("PATCH", `/api/agents/${enc(agentId)}/connectors/${enc(connectorId)}`, input), "connector"),
  deleteConnector: (agentId: string, connectorId: string) =>
    req<unknown>("DELETE", `/api/agents/${enc(agentId)}/connectors/${enc(connectorId)}`),

  calls: async (limit = 50) => list<PhoneCall>(await req("GET", `/api/calls?limit=${limit}`), "calls"),
  placeCall: async (agentId: string, input: CallInput) => one<PhoneCall>(await req("POST", `/api/agents/${enc(agentId)}/call`, input), "call"),
  phoneSettings: () => req<PhoneSettings>("GET", "/api/settings/phone"),
  updatePhoneSettings: (patch: PhoneOptionsPatch) => req<PhoneSettings>("PATCH", "/api/settings/phone", patch),

  sudo: () => req<SudoStatus>("GET", "/api/me/sudo"),
  setSudo: (input: { password?: string; policy: SudoStatus["policy"] }) => req<SudoStatus>("PUT", "/api/me/sudo", input),
  removeSudo: () => req<unknown>("DELETE", "/api/me/sudo"),

  approvals: async () => list<Approval>(await req("GET", "/api/approvals"), "approvals"),
  decideApproval: (id: string, decision: "allow" | "deny") => req<unknown>("POST", `/api/approvals/${enc(id)}`, { decision }),

  usage: async (from: string, to: string) =>
    list<UsageRow>(await req("GET", `/api/usage?from=${enc(from)}&to=${enc(to)}`), "rows"),
  settings: async () => one<Settings>(await req("GET", "/api/settings"), "settings"),
  updateSettings: async (input: SettingsInput) => one<Settings>(await req("PATCH", "/api/settings", input), "settings"),
};

export function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return "Something went wrong. Try again.";
}
