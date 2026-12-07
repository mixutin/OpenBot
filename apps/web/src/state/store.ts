import { useSyncExternalStore } from "react";
import type {
  Agent,
  AgentActivity,
  AgentConnector,
  Approval,
  Bootstrap,
  Channel,
  Message,
  PhoneCall,
  RuntimeInfo,
  User,
} from "@openbot/shared";

export interface MessageList {
  ids: string[];
  hasMore: boolean;
  loaded: boolean;
  loading: boolean;
  error?: string;
}

export type Panel =
  | { kind: "thread"; rootId: string; channelId: string }
  | { kind: "members"; channelId: string }
  | { kind: "agent"; agentId: string }
  | { kind: "desktop"; agentId: string };

export type Dialog =
  | { kind: "agent"; agentId?: string }
  | { kind: "channel" }
  | { kind: "message" }
  | { kind: "browse" }
  | { kind: "profile" }
  | { kind: "switcher" }
  | { kind: "mcp"; agentId: string; mcpId?: string }
  | { kind: "connector"; agentId: string; connectorId?: string }
  | { kind: "call"; agentId: string }
  | { kind: "addMembers"; channelId: string }
  | { kind: "editChannel"; channelId: string }
  | { kind: "confirm"; title: string; body: string; confirmLabel: string; danger?: boolean; onConfirm: () => Promise<void> | void };

export interface Toast {
  id: number;
  tone: "info" | "error" | "success";
  text: string;
}

export type Connection = { state: "connecting" | "open" } | { state: "closed"; retryAt: number };

export interface State {
  boot: Bootstrap | null;
  me: User | null;
  users: Record<string, User>;
  agents: Record<string, Agent>;
  channels: Record<string, Channel>;
  messages: Record<string, Message>;
  /** Keyed by channel id (top level) or "t:" + thread root id. */
  lists: Record<string, MessageList>;
  /** Live activity per reply message, merged with metadata.activity. */
  activity: Record<string, AgentActivity[]>;
  /** channelId -> memberKey ("user:id") -> expiry timestamp. */
  typing: Record<string, Record<string, number>>;
  approvals: Record<string, Approval>;
  runtimes: Record<string, RuntimeInfo>;
  /** Outside chat app bots, by connector id (only loaded for agents you manage). */
  connectors: Record<string, AgentConnector>;
  /** Phone calls you can see, by call id. */
  calls: Record<string, PhoneCall>;
  connection: Connection;
  path: string;
  panel: Panel | null;
  dialog: Dialog | null;
  drawerOpen: boolean;
  toasts: Toast[];
  /** Last read id per channel at the moment the channel was opened (drives the unread divider). */
  unreadMarker: Record<string, string | null>;
  /** Message being edited inline. */
  editingId: string | null;
}

const initial: State = {
  boot: null,
  me: null,
  users: {},
  agents: {},
  channels: {},
  messages: {},
  lists: {},
  activity: {},
  typing: {},
  approvals: {},
  runtimes: {},
  connectors: {},
  calls: {},
  connection: { state: "connecting" },
  path: typeof location !== "undefined" ? location.pathname : "/",
  panel: null,
  dialog: null,
  drawerOpen: false,
  toasts: [],
  unreadMarker: {},
  editingId: null,
};

let state: State = initial;
const listeners = new Set<() => void>();

export function getState(): State {
  return state;
}

export function setState(update: Partial<State> | ((s: State) => Partial<State>)): void {
  const patch = typeof update === "function" ? update(state) : update;
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** Subscribe to a slice of state. The selector must return stable references for unchanged data. */
export function useStore<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(
    subscribe,
    () => selector(state),
    () => selector(state),
  );
}

let toastSeq = 0;
export function toast(text: string, tone: Toast["tone"] = "info"): void {
  const id = ++toastSeq;
  setState((s) => ({ toasts: [...s.toasts, { id, tone, text }].slice(-4) }));
  setTimeout(() => setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), tone === "error" ? 7000 : 4000);
}

export function dismissToast(id: number): void {
  setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

export function openDialog(dialog: Dialog): void {
  setState({ dialog });
}

export function closeDialog(): void {
  setState({ dialog: null });
}

export function openPanel(panel: Panel | null): void {
  setState({ panel });
}

/** Drafts are kept in memory only, per channel or thread. */
export const drafts = new Map<string, string>();

export function memberKey(type: string, id: string): string {
  return `${type}:${id}`;
}
