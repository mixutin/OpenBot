import type { Agent, AgentConnector, Approval, Channel, MemberRef, Message, PhoneCall, ServerEvent, User } from "@openbot/shared";
import { api, errorMessage } from "../api/client";
import { Realtime } from "../api/realtime";
import { notifyDesktop, startDesktopBridge } from "../lib/desktop";
import { channelPath, navigate, parseRoute } from "../lib/router";
import { getState, memberKey, setState, toast, type MessageList, type State } from "./store";

let realtime: Realtime | null = null;

function byId<T extends { id: string }>(items: T[]): Record<string, T> {
  const out: Record<string, T> = {};
  for (const it of items) out[it.id] = it;
  return out;
}

export function listKey(channelId: string, threadRootId: string | null | undefined): string {
  return threadRootId ? `t:${threadRootId}` : channelId;
}

const emptyList: MessageList = { ids: [], hasMore: false, loaded: false, loading: false };

/* ---------- boot ---------- */

export async function boot(): Promise<void> {
  try {
    const b = await api.bootstrap();
    setState({ boot: b, me: b.user });
    if (b.user) await loadWorkspace();
  } catch (err) {
    setState({
      boot: {
        mode: "enterprise",
        workspaceName: "OpenBot",
        setupRequired: false,
        user: null,
        features: { docker: false, phone: false, anthropicKey: false },
        version: "",
      },
    });
    toast(errorMessage(err), "error");
  }
}

export async function refreshBootstrap(): Promise<void> {
  const b = await api.bootstrap();
  setState({ boot: b, me: b.user });
  if (b.user) await loadWorkspace();
}

export async function loadWorkspace(): Promise<void> {
  const [users, agents, channels] = await Promise.all([api.users(), api.agents(), api.channels()]);
  setState((s) => ({
    users: byId(users),
    agents: byId(agents),
    channels: byId(channels),
    me: users.find((u) => u.id === s.me?.id) ?? s.me,
  }));
  void loadApprovals();
  if (!realtime) {
    realtime = new Realtime({
      onEvent: applyEvent,
      onState: (connection) => setState({ connection }),
      onResync: () => void resync(),
    });
    realtime.start();
    setInterval(expireTyping, 1000);
    startDesktopBridge();
  }
}

export function retryRealtime(): void {
  realtime?.retryNow();
}

export function sendTyping(channelId: string): void {
  realtime?.send({ type: "typing", channelId });
}

export async function signOut(): Promise<void> {
  try {
    await api.logout();
  } catch {
    /* sign out locally anyway */
  }
  realtime?.stop();
  realtime = null;
  location.assign("/");
}

async function resync(): Promise<void> {
  try {
    const [users, agents, channels] = await Promise.all([api.users(), api.agents(), api.channels()]);
    setState({ users: byId(users), agents: byId(agents), channels: byId(channels) });
    void loadApprovals();
    const route = parseRoute(getState().path);
    if (route.name === "channel") await loadHistory(route.channelId, { fresh: true });
    const panel = getState().panel;
    if (panel?.kind === "thread") await loadThread(panel.channelId, panel.rootId, { fresh: true });
  } catch (err) {
    toast(`Could not refresh after reconnecting: ${errorMessage(err)}`, "error");
  }
}

/* ---------- messages ---------- */

function insertSorted(ids: string[], id: string): string[] {
  if (ids.includes(id)) return ids;
  const last = ids[ids.length - 1];
  if (last === undefined || last < id) return [...ids, id];
  const next = [...ids, id];
  next.sort();
  return next;
}

function upsertMessages(s: State, msgs: Message[]): Pick<State, "messages" | "lists"> {
  const messages = { ...s.messages };
  const lists = { ...s.lists };
  for (const m of msgs) {
    messages[m.id] = m;
    const key = listKey(m.channelId, m.threadRootId);
    const list = lists[key];
    if (list?.loaded) lists[key] = { ...list, ids: insertSorted(list.ids, m.id) };
  }
  return { messages, lists };
}

export function upsertMessage(m: Message): void {
  setState((s) => upsertMessages(s, [m]));
}

export async function loadHistory(channelId: string, opts: { fresh?: boolean } = {}): Promise<void> {
  const cur = getState().lists[channelId];
  if (cur?.loading || (cur?.loaded && !opts.fresh)) return;
  setState((s) => ({ lists: { ...s.lists, [channelId]: { ...(s.lists[channelId] ?? emptyList), loading: true, error: undefined } } }));
  try {
    const page = await api.messages(channelId, { limit: 50 });
    setState((s) => {
      const messages = { ...s.messages };
      for (const m of page.messages) messages[m.id] = m;
      const prev = s.lists[channelId];
      const newIds = page.messages.map((m) => m.id);
      // Keep older pages if the fresh page overlaps what we already have.
      let ids = newIds;
      let hasMore = page.hasMore;
      if (prev?.loaded && prev.ids.length && newIds.length && newIds[0]! <= prev.ids[prev.ids.length - 1]!) {
        const older = prev.ids.filter((id) => id < newIds[0]!);
        ids = [...older, ...newIds];
        hasMore = prev.hasMore;
      }
      return { messages, lists: { ...s.lists, [channelId]: { ids, hasMore, loaded: true, loading: false } } };
    });
  } catch (err) {
    setState((s) => ({
      lists: { ...s.lists, [channelId]: { ...(s.lists[channelId] ?? emptyList), loading: false, error: errorMessage(err) } },
    }));
  }
}

export async function loadOlder(channelId: string): Promise<void> {
  const cur = getState().lists[channelId];
  if (!cur || cur.loading || !cur.hasMore || !cur.ids.length) return;
  setState((s) => ({ lists: { ...s.lists, [channelId]: { ...cur, loading: true } } }));
  try {
    const page = await api.messages(channelId, { before: cur.ids[0], limit: 50 });
    setState((s) => {
      const messages = { ...s.messages };
      for (const m of page.messages) messages[m.id] = m;
      const list = s.lists[channelId] ?? cur;
      const ids = [...page.messages.map((m) => m.id).filter((id) => !list.ids.includes(id)), ...list.ids];
      return { messages, lists: { ...s.lists, [channelId]: { ...list, ids, hasMore: page.hasMore, loading: false } } };
    });
  } catch (err) {
    setState((s) => ({ lists: { ...s.lists, [channelId]: { ...cur, loading: false } } }));
    toast(`Could not load older messages: ${errorMessage(err)}`, "error");
  }
}

export async function loadThread(channelId: string, rootId: string, opts: { fresh?: boolean } = {}): Promise<void> {
  const key = listKey(channelId, rootId);
  const cur = getState().lists[key];
  if (cur?.loading || (cur?.loaded && !opts.fresh)) return;
  setState((s) => ({ lists: { ...s.lists, [key]: { ...(s.lists[key] ?? emptyList), loading: true } } }));
  try {
    const page = await api.messages(channelId, { thread: rootId, limit: 200 });
    setState((s) => {
      const messages = { ...s.messages };
      for (const m of page.messages) messages[m.id] = m;
      const ids = page.messages.filter((m) => m.id !== rootId).map((m) => m.id);
      return { messages, lists: { ...s.lists, [key]: { ids, hasMore: false, loaded: true, loading: false } } };
    });
  } catch (err) {
    setState((s) => ({ lists: { ...s.lists, [key]: { ...(s.lists[key] ?? emptyList), loading: false, error: errorMessage(err) } } }));
  }
}

export async function sendMessage(channelId: string, text: string, threadRootId?: string): Promise<boolean> {
  try {
    const m = await api.postMessage(channelId, text, threadRootId);
    if (m && typeof m === "object" && "id" in m) {
      upsertMessage(m);
      if (threadRootId) bumpReplyCount(threadRootId, m);
    }
    return true;
  } catch (err) {
    toast(`Message not sent: ${errorMessage(err)}`, "error");
    return false;
  }
}

const countedReplies = new Set<string>();
function bumpReplyCount(rootId: string, reply: Message): void {
  if (countedReplies.has(reply.id)) return;
  countedReplies.add(reply.id);
  setState((s) => {
    const root = s.messages[rootId];
    if (!root) return {};
    return {
      messages: {
        ...s.messages,
        [rootId]: { ...root, replyCount: (root.replyCount ?? 0) + 1, lastReplyAt: reply.createdAt },
      },
    };
  });
}

export async function editMessage(id: string, text: string): Promise<boolean> {
  try {
    const m = await api.editMessage(id, text);
    if (m && typeof m === "object" && "id" in m) upsertMessage(m);
    return true;
  } catch (err) {
    toast(`Could not save the edit: ${errorMessage(err)}`, "error");
    return false;
  }
}

export async function deleteMessage(id: string): Promise<void> {
  try {
    await api.deleteMessage(id);
    removeMessage(id);
  } catch (err) {
    toast(`Could not delete the message: ${errorMessage(err)}`, "error");
  }
}

function removeMessage(id: string): void {
  setState((s) => {
    const m = s.messages[id];
    if (!m) return {};
    const key = listKey(m.channelId, m.threadRootId);
    const list = s.lists[key];
    const messages = { ...s.messages };
    delete messages[id];
    return {
      messages,
      lists: list ? { ...s.lists, [key]: { ...list, ids: list.ids.filter((x) => x !== id) } } : s.lists,
    };
  });
}

export async function stopReply(id: string): Promise<void> {
  try {
    await api.stopMessage(id);
  } catch (err) {
    toast(`Could not stop the reply: ${errorMessage(err)}`, "error");
  }
}

export async function decideApproval(id: string, decision: "allow" | "deny"): Promise<void> {
  try {
    const res = await api.decideApproval(id, decision);
    const me = getState().me;
    setState((s) => {
      // The server answers with the decided approval; use it even if the card's request was never loaded.
      const returned = res && typeof res === "object" && (res as Approval).id === id ? (res as Approval) : null;
      const a = returned ?? s.approvals[id];
      if (!a) return {};
      return {
        approvals: {
          ...s.approvals,
          [id]: returned ?? { ...a, status: decision === "allow" ? "allowed" : "denied", decidedBy: me?.id ?? null },
        },
      };
    });
  } catch (err) {
    toast(`Could not send your decision: ${errorMessage(err)}`, "error");
  }
}

/** Pending approvals, so approval cards keep working after a reload or reconnect. */
async function loadApprovals(): Promise<void> {
  try {
    const list = await api.approvals();
    setState((s) => {
      const approvals = { ...s.approvals };
      for (const a of list) approvals[a.id] = a;
      return { approvals };
    });
  } catch {
    /* older servers have no list endpoint; cards still arrive over the socket */
  }
}

/* ---------- connectors and calls ---------- */

export function upsertConnector(c: AgentConnector): void {
  setState((s) => ({ connectors: { ...s.connectors, [c.id]: c } }));
}

export function removeConnector(id: string): void {
  setState((s) => {
    const connectors = { ...s.connectors };
    delete connectors[id];
    return { connectors };
  });
}

/** Replace the stored connectors of one agent with a fresh list. */
export function setAgentConnectors(agentId: string, list: AgentConnector[]): void {
  setState((s) => {
    const connectors: Record<string, AgentConnector> = {};
    for (const c of Object.values(s.connectors)) if (c.agentId !== agentId) connectors[c.id] = c;
    for (const c of list) connectors[c.id] = c;
    return { connectors };
  });
}

export function upsertCalls(list: PhoneCall[]): void {
  setState((s) => {
    const calls = { ...s.calls };
    for (const c of list) calls[c.id] = c;
    return { calls };
  });
}

/* ---------- read state ---------- */

let readTimer: ReturnType<typeof setTimeout> | null = null;
export function markChannelRead(channelId: string): void {
  if (readTimer) clearTimeout(readTimer);
  readTimer = setTimeout(() => {
    const s = getState();
    const list = s.lists[channelId];
    const ch = s.channels[channelId];
    const last = list?.ids[list.ids.length - 1];
    if (!ch || !last) return;
    if (ch.unreadCount === 0 && ch.mentionCount === 0 && ch.lastReadId && ch.lastReadId >= last) return;
    setState((st) => ({
      channels: { ...st.channels, [channelId]: { ...ch, unreadCount: 0, mentionCount: 0, lastReadId: last } },
    }));
    api.markRead(channelId, last).catch(() => {
      /* non-critical */
    });
  }, 400);
}

/* ---------- channels ---------- */

export function upsertChannel(c: Channel): void {
  setState((s) => ({ channels: { ...s.channels, [c.id]: c } }));
}

/** Open (or create) the DM or group chat with exactly these other members. */
export async function openConversationWith(members: MemberRef[]): Promise<void> {
  const s = getState();
  const me = s.me;
  if (!me || members.length === 0) return;
  const wanted = new Set(members.map((m) => memberKey(m.type, m.id)));
  wanted.add(memberKey("user", me.id));
  const kind = members.length === 1 ? "dm" : "group";
  const existing = Object.values(s.channels).find(
    (c) =>
      c.kind === kind &&
      !c.archived &&
      c.members.length === wanted.size &&
      c.members.every((m) => wanted.has(memberKey(m.type, m.id))),
  );
  if (existing) {
    navigate(channelPath(existing.id));
    return;
  }
  try {
    const c = await api.createChannel({ kind, members });
    upsertChannel(c);
    navigate(channelPath(c.id));
  } catch (err) {
    toast(`Could not start the conversation: ${errorMessage(err)}`, "error");
  }
}

/* ---------- agents ---------- */

export function upsertAgent(a: Agent): void {
  setState((s) => ({ agents: { ...s.agents, [a.id]: a } }));
}

export function upsertUser(u: User): void {
  setState((s) => ({ users: { ...s.users, [u.id]: u }, me: s.me?.id === u.id ? u : s.me }));
}

export async function refreshRuntime(agentId: string): Promise<void> {
  try {
    const r = await api.runtime(agentId);
    setState((s) => ({ runtimes: { ...s.runtimes, [agentId]: r } }));
  } catch (err) {
    setState((s) => ({
      runtimes: { ...s.runtimes, [agentId]: { kind: s.agents[agentId]?.runtime ?? "local", state: "error", desktop: false, detail: errorMessage(err) } },
    }));
  }
}

/* ---------- typing ---------- */

function expireTyping(): void {
  const now = Date.now();
  const t = getState().typing;
  let changed = false;
  const next: State["typing"] = {};
  for (const [cid, members] of Object.entries(t)) {
    const kept: Record<string, number> = {};
    for (const [k, exp] of Object.entries(members)) {
      if (exp > now) kept[k] = exp;
      else changed = true;
    }
    if (Object.keys(kept).length) next[cid] = kept;
  }
  if (changed) setState({ typing: next });
}

/* ---------- realtime events ---------- */

function currentChannelId(): string | null {
  const r = parseRoute(getState().path);
  return r.name === "channel" ? r.channelId : null;
}

function mentionsMe(m: Message, me: User | null): boolean {
  if (!me) return false;
  if (m.metadata.mentions?.some((x) => x.type === "user" && x.id === me.id)) return true;
  return new RegExp(`(^|[^\\w@])@${me.handle}\\b`, "i").test(m.text);
}

/** Replies that were still streaming when they arrived; notify once they finish. */
const pendingNotify = new Set<string>();
const notified = new Set<string>();

/** Native notification (desktop app only) for a mention or a direct message while the window is in the background. */
function maybeNotify(m: Message): void {
  if (notified.has(m.id)) return;
  const s = getState();
  if (m.author.type === "user" && m.author.id === s.me?.id) return;
  if (m.author.type === "system") return;
  const ch = s.channels[m.channelId];
  if (!ch) return;
  const direct = ch.kind !== "channel";
  if (!direct && !mentionsMe(m, s.me)) return;
  if (document.visibilityState === "visible" && document.hasFocus()) return;
  notified.add(m.id);
  const author = m.author.type === "agent" ? s.agents[m.author.id]?.name : s.users[m.author.id]?.name;
  const where = ch.kind === "channel" ? ` in #${ch.name}` : ch.kind === "group" ? " in a group chat" : "";
  const body = m.text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replace(/[*_`#>~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  notifyDesktop(`${author ?? "Someone"}${where}`, body.length > 180 ? `${body.slice(0, 179)}…` : body || "Sent a message", {
    tag: m.id,
    path: channelPath(m.channelId),
  });
}

export function applyEvent(ev: ServerEvent): void {
  const s = getState();
  switch (ev.type) {
    case "hello":
      upsertUser(ev.user);
      setState({ me: ev.user });
      return;
    case "message.created": {
      const m = ev.message;
      const isNew = !s.messages[m.id];
      setState((st) => {
        const patch = upsertMessages(st, [m]);
        // A new message from someone ends their typing indicator.
        const typing = { ...st.typing };
        const t = typing[m.channelId];
        if (t && t[memberKey(m.author.type, m.author.id)]) {
          const rest = { ...t };
          delete rest[memberKey(m.author.type, m.author.id)];
          typing[m.channelId] = rest;
        }
        return { ...patch, typing };
      });
      if (m.threadRootId) bumpReplyCount(m.threadRootId, m);
      if (isNew) {
        if (m.status === "streaming") pendingNotify.add(m.id);
        else maybeNotify(m);
      }
      const mine = m.author.type === "user" && m.author.id === s.me?.id;
      if (isNew && !mine && !m.threadRootId) {
        const visible = currentChannelId() === m.channelId && document.visibilityState === "visible";
        if (visible) markChannelRead(m.channelId);
        else {
          const ch = getState().channels[m.channelId];
          if (ch) {
            const dmLike = ch.kind !== "channel";
            upsertChannel({
              ...ch,
              unreadCount: ch.unreadCount + 1,
              mentionCount: ch.mentionCount + (mentionsMe(m, s.me) || dmLike ? 1 : 0),
              lastMessageAt: m.createdAt,
            });
          }
        }
      }
      return;
    }
    case "message.updated":
      upsertMessage(ev.message);
      if (pendingNotify.has(ev.message.id) && ev.message.status !== "streaming") {
        pendingNotify.delete(ev.message.id);
        if (ev.message.status === "complete") maybeNotify(ev.message);
      }
      if (ev.message.metadata.activity) {
        setState((st) => {
          const activity = { ...st.activity };
          delete activity[ev.message.id];
          return ev.message.status === "streaming" ? {} : { activity };
        });
      }
      return;
    case "message.deleted":
      removeMessage(ev.messageId);
      return;
    case "message.stream": {
      const m = s.messages[ev.messageId];
      if (!m) return;
      setState((st) => ({
        messages: { ...st.messages, [m.id]: { ...m, text: m.text + ev.delta, status: "streaming" } },
      }));
      return;
    }
    case "agent.activity":
      setState((st) => {
        const prev = st.activity[ev.messageId] ?? [];
        if (prev.some((a) => a.id === ev.activity.id)) {
          return { activity: { ...st.activity, [ev.messageId]: prev.map((a) => (a.id === ev.activity.id ? ev.activity : a)) } };
        }
        return { activity: { ...st.activity, [ev.messageId]: [...prev, ev.activity] } };
      });
      return;
    case "agent.status": {
      const a = s.agents[ev.agentId];
      setState((st) => ({
        agents: a ? { ...st.agents, [a.id]: { ...a, status: ev.status } } : st.agents,
        runtimes: ev.runtime ? { ...st.runtimes, [ev.agentId]: ev.runtime } : st.runtimes,
      }));
      return;
    }
    case "channel.created":
    case "channel.updated":
      upsertChannel(ev.channel);
      return;
    case "channel.removed": {
      setState((st) => {
        const channels = { ...st.channels };
        delete channels[ev.channelId];
        return { channels };
      });
      if (currentChannelId() === ev.channelId) navigate("/", { replace: true });
      return;
    }
    case "member.updated":
      if (ev.member.type === "user") upsertUser(ev.member.user);
      else upsertAgent(ev.member.agent);
      return;
    case "typing": {
      if (ev.member.type === "user" && ev.member.id === s.me?.id) return;
      setState((st) => ({
        typing: {
          ...st.typing,
          [ev.channelId]: { ...(st.typing[ev.channelId] ?? {}), [memberKey(ev.member.type, ev.member.id)]: Date.now() + 5000 },
        },
      }));
      return;
    }
    case "presence": {
      const u = s.users[ev.userId];
      if (u) upsertUser({ ...u, online: ev.online });
      return;
    }
    case "approval.requested":
    case "approval.resolved":
      setState((st) => ({ approvals: { ...st.approvals, [ev.approval.id]: ev.approval } }));
      return;
    case "connector.updated":
      upsertConnector(ev.connector);
      return;
    case "connector.removed":
      removeConnector(ev.connectorId);
      return;
    case "call.updated":
      upsertCalls([ev.call]);
      if (ev.call.status === "failed") {
        const a = s.agents[ev.call.agentId];
        toast(`${a?.name ?? "An agent"} could not complete the call to ${ev.call.number}.`, "error");
      }
      return;
  }
}
