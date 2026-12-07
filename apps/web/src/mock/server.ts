/**
 * In-memory mock of the OpenBot server for UI development (VITE_MOCK=1).
 * Never included in production builds: main.tsx imports it dynamically behind import.meta.env.VITE_MOCK.
 */
import {
  DEFAULT_MODEL,
  extractMentions,
  toHandle,
  type Agent,
  type AgentActivity,
  type AgentConnector,
  type AgentConnectorInput,
  type AgentInput,
  type Bootstrap,
  type Channel,
  type ChannelInput,
  type McpServerInput,
  type MemberRef,
  type Message,
  type PhoneCall,
  type ServerEvent,
} from "@openbot/shared";
import { ApiError, type SocketLike, type Transport } from "../api/transport";
import * as db from "./data";

const params = new URLSearchParams(location.search);
const scenario = params.get("mock") ?? sessionStorage.getItem("openbot.mock") ?? "";
if (params.get("mock")) sessionStorage.setItem("openbot.mock", scenario);

let signedIn = scenario !== "signin" && scenario !== "setup";
const sockets = new Set<MockSocket>();
const iso = (t = Date.now()) => new Date(t).toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function emit(ev: ServerEvent) {
  const data = JSON.stringify(ev);
  for (const s of sockets) s.deliver(data);
}

class MockSocket implements SocketLike {
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readyState = 0;
  constructor() {
    setTimeout(() => {
      this.readyState = 1;
      sockets.add(this);
      this.onopen?.(new Event("open"));
      this.deliver(JSON.stringify({ type: "hello", user: db.users[0]!, serverTime: iso() }));
      for (const a of db.approvals) this.deliver(JSON.stringify({ type: "approval.requested", approval: a }));
      startDemo();
    }, 120);
  }
  deliver(data: string) {
    if (this.readyState === 1) this.onmessage?.(new MessageEvent("message", { data }));
  }
  send(data: string) {
    const ev = JSON.parse(data) as { type: string };
    void ev;
  }
  close() {
    this.readyState = 3;
    sockets.delete(this);
    this.onclose?.(new CloseEvent("close"));
  }
}

function channelFor(id: string): Channel {
  const c = db.channels.find((x) => x.id === id);
  if (!c) throw new ApiError(404, "not_found", "That conversation does not exist or you are not a member.");
  return c;
}

function withThreadInfo(m: Message): Message {
  const replies = db.messages.filter((r) => r.threadRootId === m.id);
  if (!replies.length) return m;
  return { ...m, replyCount: replies.length, lastReplyAt: replies.at(-1)!.createdAt };
}

function postMessage(channelId: string, author: Message["author"], text: string, threadRootId: string | null, extra: Partial<Message> = {}): Message {
  const m: Message = {
    id: db.newId(),
    channelId,
    threadRootId,
    author,
    text,
    status: "complete",
    metadata: {},
    createdAt: iso(),
    editedAt: null,
    deleted: false,
    ...extra,
  };
  db.messages.push(m);
  const c = db.channels.find((x) => x.id === channelId);
  if (c && !threadRootId) c.lastMessageAt = m.createdAt;
  emit({ type: "message.created", message: m });
  if (threadRootId) {
    const root = db.messages.find((r) => r.id === threadRootId);
    if (root) emit({ type: "message.updated", message: withThreadInfo(root) });
  }
  return m;
}

function setAgentStatus(agentId: string, status: Agent["status"]) {
  const a = db.agents.find((x) => x.id === agentId);
  if (!a) return;
  a.status = status;
  emit({ type: "agent.status", agentId, status });
}

interface Script {
  steps: [AgentActivity["kind"], string, string?][];
  text: string;
  stepMs?: number;
}

function scriptFor(agent: Agent, prompt: string): Script {
  if (agent.id === "a_theo" && /build|slow|staging/i.test(prompt)) {
    return {
      stepMs: 2600,
      steps: [
        ["shell", "Running git log --since='1 week' -- package.json"],
        ["file", "Reading .github/workflows/staging.yml"],
        ["shell", "Running npm run build -- --profile", "Bundling took 6 min 40 s"],
        ["thinking", "Comparing build profiles from this week and last week"],
        ["fetch", "Reading github.com/vitejs/vite/releases"],
        ["file", "Editing vite.config.ts"],
        ["shell", "Running npm run build", "3 min 52 s"],
      ],
      text: [
        "The slowdown came from the icon package added on Monday: it ships 4,000 separate files and the build was transforming all of them.",
        "",
        "I switched to importing only the icons we use. The staging build is back to **3 min 52 s**, a bit faster than before.",
        "",
        "```diff",
        "- import * as Icons from \"@acme/icons\";",
        "+ import { CalendarIcon, ClockIcon } from \"@acme/icons\";",
        "```",
        "",
        "The change is on `perf/staging-build`. Want me to open a pull request?",
      ].join("\n"),
    };
  }
  if (agent.capabilities.web) {
    return {
      steps: [
        ["thinking", "Working out what you need"],
        ["search", `Searching the web for ${prompt.replace(/@\w+/g, "").trim().slice(0, 48) || "the topic"}`],
        ["fetch", "Reading en.wikipedia.org"],
        ["fetch", "Reading docs.python.org"],
        ["thinking", "Writing the answer"],
      ],
      text: `Here is what I found.\n\n- The short answer is yes, with one caveat about timing.\n- Two of the three sources agree on the numbers; the third is older.\n\nWant me to go deeper on any of these?`,
    };
  }
  return { steps: [["thinking", "Thinking it through"]], text: "Got it. I will take care of that and report back here when it is done." };
}

async function runAgent(agent: Agent, channelId: string, threadRootId: string | null, prompt: string, delayMs = 400) {
  await sleep(delayMs);
  const script = scriptFor(agent, prompt);
  const startedAt = Date.now();
  setAgentStatus(agent.id, "working");
  const reply = postMessage(channelId, { type: "agent", id: agent.id }, "", threadRootId, { status: "streaming" });
  const steps: AgentActivity[] = [];
  for (const [kind, label, detail] of script.steps) {
    if (stopped.has(reply.id)) break;
    await sleep((script.stepMs ?? 1100) * (0.7 + Math.random() * 0.6));
    const a: AgentActivity = { id: db.newId(), kind, label, detail, at: iso() };
    steps.push(a);
    emit({ type: "agent.activity", channelId, messageId: reply.id, agentId: agent.id, activity: a });
  }
  const words = script.text.split(/(?<=\s)/);
  let text = "";
  for (let i = 0; i < words.length && !stopped.has(reply.id); i += 3) {
    const delta = words.slice(i, i + 3).join("");
    text += delta;
    emit({ type: "message.stream", channelId, messageId: reply.id, delta });
    await sleep(45 + Math.random() * 60);
  }
  const final: Message = {
    ...reply,
    text,
    status: stopped.has(reply.id) ? "stopped" : "complete",
    metadata: { activity: steps, costUsd: 0.05 + Math.random() * 0.3, durationMs: Date.now() - startedAt },
  };
  const idx = db.messages.findIndex((m) => m.id === reply.id);
  if (idx >= 0) db.messages[idx] = final;
  emit({ type: "message.updated", message: final });
  setAgentStatus(agent.id, "idle");
}

const stopped = new Set<string>();

function respondTo(m: Message) {
  const c = db.channels.find((x) => x.id === m.channelId);
  if (!c) return;
  const handles = extractMentions(m.text);
  const targets = new Set<Agent>();
  if (c.kind === "dm") {
    const other = c.members.find((x) => x.type === "agent");
    const a = other && db.agents.find((x) => x.id === other.id);
    if (a) targets.add(a);
  }
  for (const h of handles) {
    const a = db.agents.find((x) => x.handle === h);
    if (a) targets.add(a);
  }
  let delay = 500;
  for (const a of targets) {
    void runAgent(a, m.channelId, m.threadRootId, m.text, delay);
    delay += 1500;
  }
  // A person types back now and then, so typing indicators can be reviewed.
  if (c.members.some((x) => x.id === "u_jonas") && Math.random() < 0.5) {
    setTimeout(() => emit({ type: "typing", channelId: c.id, member: { type: "user", id: "u_jonas" } }), 1500);
  }
}

let demoStarted = false;
function startDemo() {
  if (demoStarted || scenario === "quiet") return;
  demoStarted = true;
  const theo = db.agents.find((a) => a.id === "a_theo")!;
  const trigger = [...db.messages].reverse().find((m) => m.channelId === "c_eng" && m.author.type === "user");
  void runAgent(theo, "c_eng", null, trigger?.text ?? "staging build is slow", 600);
  setTimeout(() => emit({ type: "typing", channelId: "c_launch", member: { type: "user", id: "u_sofia" } }), 3000);
}

type Handler = (m: RegExpMatchArray, body: any) => unknown; // eslint-disable-line @typescript-eslint/no-explicit-any

const individual = scenario === "individual";
const PLATFORM = { discord: "Discord", telegram: "Telegram", slack: "Slack" } as const;

function emitConnector(c: AgentConnector) {
  emit({ type: "connector.updated", connector: structuredClone(c) });
}

/** Pretend to (re)start a bot: connecting, then connected (or an error for an obviously bad token). */
function startConnector(c: AgentConnector, badToken = false) {
  if (!c.enabled) {
    c.status = "stopped";
    c.detail = undefined;
    emitConnector(c);
    return;
  }
  c.status = "connecting";
  c.detail = `Connecting to ${PLATFORM[c.platform]}.`;
  emitConnector(c);
  setTimeout(() => {
    if (badToken || !c.configured) {
      c.status = "error";
      c.detail = c.configured ? `${PLATFORM[c.platform]} rejected the token. Check it and paste it again.` : "Add a token to connect.";
    } else {
      const agent = db.agents.find((a) => a.id === c.agentId);
      c.status = "connected";
      c.detail =
        c.platform === "discord"
          ? `Connected as ${agent?.name ?? "bot"}#${1000 + Math.floor(Math.random() * 9000)}. Invite it to a server: https://discord.com/oauth2/authorize?client_id=1318273645501829120&scope=bot&permissions=274877975616`
          : `Connected as @${agent?.handle ?? "bot"}_bot.`;
    }
    emitConnector(c);
  }, 1600);
}

function connectorConfig(c: AgentConnector, cfg: Record<string, unknown> | undefined) {
  if (!cfg) return;
  for (const [k, v] of Object.entries(cfg)) {
    if (v === null || v === "" || (Array.isArray(v) && v.length === 0)) delete c.config[k];
    else c.config[k] = v;
  }
}

function emitCall(c: PhoneCall) {
  emit({ type: "call.updated", call: structuredClone(c) });
}

function phoneView() {
  const s = db.settings.phone;
  const configured = s.configured && s.provider === "twilio" && scenario !== "nophone";
  const base = "https://chat.northwind.dev";
  return {
    configured,
    reason: configured
      ? null
      : s.provider === "telnyx"
        ? "Telnyx isn't supported yet. Choose Twilio."
        : !s.configured
          ? "Enter the Twilio Account SID, Auth Token and number."
          : "Phone calls need a public https:// address the provider can reach. Set OPENBOT_PUBLIC_URL (publicUrl in the config file) to it, e.g. https://chat.example.com behind Caddy, or a tunnel URL in individual mode.",
    provider: s.provider,
    number: s.number,
    publicUrl: scenario === "nophone" ? null : base,
    webhooks: scenario === "nophone" ? null : { voice: `${base}/api/phone/twilio/voice`, status: `${base}/api/phone/twilio/status` },
    options: db.phoneOptions,
    help: {
      inboundAgentId: "The agent that answers when a member calls the workspace number. Callers whose number isn't on a member's profile hear a short message and the call ends.",
      language: "Speech language, e.g. fi-FI or en-US. \"multi\" detects the language automatically with Deepgram or ElevenLabs.",
      voice: "Voice for the text-to-speech provider, e.g. fi-FI-Wavenet-A for Google. Test a few: Finnish voices differ a lot.",
    },
  };
}

function requireIndividual() {
  if (!individual) throw new ApiError(404, "sudo_unavailable", "Sudo is only available when OpenBot runs on your own computer.");
}

const routes: [string, RegExp, Handler][] = [
  [
    "GET",
    /^\/api\/bootstrap$/,
    (): Bootstrap => ({
      mode: individual ? "individual" : "enterprise",
      workspaceName: db.settings.workspaceName,
      setupRequired: scenario === "setup",
      user: signedIn ? db.users[0]! : null,
      features: { docker: scenario !== "nodocker", phone: db.settings.phone.configured, anthropicKey: db.settings.anthropicKeySet },
      version: "0.1.0-mock",
    }),
  ],
  ["POST", /^\/api\/auth\/login$/, (_m, b) => {
    if (!b.password || b.password.length < 4) throw new ApiError(401, "invalid_credentials", "That email and password do not match an account. Check them and try again.");
    signedIn = true;
    return { ok: true };
  }],
  ["POST", /^\/api\/auth\/logout$/, () => ((signedIn = false), { ok: true })],
  ["POST", /^\/api\/setup$/, () => ((signedIn = true), { ok: true })],
  ["GET", /^\/api\/invites\/token\/([^/]+)$/, (m) => {
    if (m[1] === "expired") throw new ApiError(410, "invite_expired", "This invite link has expired.");
    return { workspaceName: db.settings.workspaceName, email: null, role: "member", expiresAt: iso(Date.now() + 86400000 * 5) };
  }],
  ["POST", /^\/api\/invites\/token\/([^/]+)\/accept$/, () => ((signedIn = true), { ok: true })],
  ["GET", /^\/api\/invites$/, () => db.invites],
  ["POST", /^\/api\/invites$/, (_m, b) => {
    const inv = { id: db.newId(), email: b.email ?? null, role: b.role, createdBy: db.ME, createdAt: iso(), expiresAt: iso(Date.now() + 7 * 86400000), acceptedAt: null, url: `${location.origin}/invite/${Math.random().toString(36).slice(2, 12)}${Math.random().toString(36).slice(2, 12)}` };
    db.invites.unshift(inv);
    return inv;
  }],
  ["DELETE", /^\/api\/invites\/([^/]+)$/, (m) => (db.invites.splice(db.invites.findIndex((i) => i.id === m[1]), 1), { ok: true })],
  ["GET", /^\/api\/users$/, () => db.users],
  ["PATCH", /^\/api\/users\/me$/, (_m, b) => {
    Object.assign(db.users[0]!, b);
    emit({ type: "member.updated", member: { type: "user", user: db.users[0]! } });
    return db.users[0];
  }],
  ["PATCH", /^\/api\/users\/([^/]+)$/, (m, b) => {
    const u = db.users.find((x) => x.id === m[1]);
    if (!u) throw new ApiError(404, "not_found", "That person was not found.");
    Object.assign(u, b);
    return u;
  }],
  ["GET", /^\/api\/channels$/, () => db.channels],
  ["GET", /^\/api\/channels\/browse$/, () => db.channels.filter((c) => c.kind === "channel" && !c.isPrivate)],
  ["POST", /^\/api\/channels$/, (_m, b: ChannelInput) => {
    if (b.kind === "channel" && db.channels.some((c) => c.name === b.name)) throw new ApiError(409, "name_taken", `A channel named #${b.name} already exists. Pick another name.`);
    const c: Channel = {
      id: db.newId(), kind: b.kind, name: b.name ?? null, topic: b.topic ?? "", isPrivate: b.isPrivate ?? b.kind !== "channel", createdBy: db.ME, createdAt: iso(), archived: false,
      members: [{ type: "user", id: db.ME, role: "owner", joinedAt: iso() }, ...(b.members ?? []).map((x) => ({ ...x, role: "member" as const, joinedAt: iso() }))],
      unreadCount: 0, mentionCount: 0, lastMessageAt: null, lastReadId: null,
    };
    db.channels.push(c);
    emit({ type: "channel.created", channel: c });
    return c;
  }],
  ["PATCH", /^\/api\/channels\/([^/]+)$/, (m, b) => {
    const c = channelFor(m[1]!);
    Object.assign(c, b);
    emit({ type: "channel.updated", channel: c });
    return c;
  }],
  ["POST", /^\/api\/channels\/([^/]+)\/members$/, (m, b) => {
    const c = channelFor(m[1]!);
    for (const x of b.members) c.members.push({ ...x, role: "member", joinedAt: iso() });
    emit({ type: "channel.updated", channel: c });
    return c;
  }],
  ["DELETE", /^\/api\/channels\/([^/]+)\/members\/(user|agent)\/([^/]+)$/, (m) => {
    const c = channelFor(m[1]!);
    c.members = c.members.filter((x) => !(x.type === m[2] && x.id === m[3]));
    emit({ type: "channel.updated", channel: c });
    return c;
  }],
  ["POST", /^\/api\/channels\/([^/]+)\/join$/, (m) => channelFor(m[1]!)],
  ["POST", /^\/api\/channels\/([^/]+)\/leave$/, () => ({ ok: true })],
  ["POST", /^\/api\/channels\/([^/]+)\/read$/, (m, b) => {
    const c = channelFor(m[1]!);
    c.lastReadId = b.messageId;
    c.unreadCount = 0;
    c.mentionCount = 0;
    return { ok: true };
  }],
  ["GET", /^\/api\/channels\/([^/?]+)\/messages(?:\?(.*))?$/, (m) => {
    const q = new URLSearchParams(m[2] ?? "");
    const limit = Number(q.get("limit") ?? 50);
    const before = q.get("before");
    const thread = q.get("thread");
    let list = db.messages.filter((x) => x.channelId === m[1]);
    list = thread ? list.filter((x) => x.threadRootId === thread || x.id === thread) : list.filter((x) => !x.threadRootId);
    if (before) list = list.filter((x) => x.id < before);
    list.sort((a, b) => (a.id < b.id ? -1 : 1));
    const page = list.slice(-limit).map(withThreadInfo);
    return { messages: page, hasMore: list.length > limit };
  }],
  ["POST", /^\/api\/channels\/([^/]+)\/messages$/, (m, b) => {
    channelFor(m[1]!);
    const msg = postMessage(m[1]!, { type: "user", id: db.ME }, b.text, b.threadRootId ?? null, {
      metadata: { mentions: extractMentions(b.text).flatMap((h): MemberRef[] => {
        const a = db.agents.find((x) => x.handle === h);
        const u = db.users.find((x) => x.handle === h);
        return a ? [{ type: "agent" as const, id: a.id }] : u ? [{ type: "user" as const, id: u.id }] : [];
      }) },
    });
    respondTo(msg);
    return msg;
  }],
  ["PATCH", /^\/api\/messages\/([^/]+)$/, (m, b) => {
    const msg = db.messages.find((x) => x.id === m[1]);
    if (!msg) throw new ApiError(404, "not_found", "That message no longer exists.");
    msg.text = b.text;
    msg.editedAt = iso();
    emit({ type: "message.updated", message: withThreadInfo(msg) });
    return withThreadInfo(msg);
  }],
  ["DELETE", /^\/api\/messages\/([^/]+)$/, (m) => {
    const i = db.messages.findIndex((x) => x.id === m[1]);
    const msg = db.messages[i];
    if (msg) {
      db.messages.splice(i, 1);
      emit({ type: "message.deleted", channelId: msg.channelId, messageId: msg.id });
    }
    return { ok: true };
  }],
  ["POST", /^\/api\/messages\/([^/]+)\/stop$/, (m) => (stopped.add(m[1]!), { ok: true })],
  ["GET", /^\/api\/agents$/, () => db.agents],
  ["POST", /^\/api\/agents$/, (_m, b: AgentInput) => {
    const handle = b.handle || toHandle(b.name);
    if (db.agents.some((a) => a.handle === handle) || db.users.some((u) => u.handle === handle)) {
      throw new ApiError(409, "handle_taken", `@${handle} is already taken. Choose another mention handle.`);
    }
    const a: Agent = {
      id: db.newId(), name: b.name, handle, title: b.title ?? "", avatarColor: b.avatarColor ?? "#6B7480", ownerId: db.ME, visibility: b.visibility ?? "workspace",
      model: b.model ?? DEFAULT_MODEL, effort: b.effort ?? "high", instructions: b.instructions ?? "", runtime: b.runtime ?? "docker",
      capabilities: { desktop: false, web: true, shell: true, phone: false, ...b.capabilities }, status: "idle", createdAt: iso(), updatedAt: iso(),
    };
    db.agents.push(a);
    db.runtimes[a.id] = { kind: a.runtime, state: "missing", desktop: false };
    emit({ type: "member.updated", member: { type: "agent", agent: a } });
    return a;
  }],
  ["GET", /^\/api\/agents\/([^/]+)$/, (m) => db.agents.find((a) => a.id === m[1])],
  ["PATCH", /^\/api\/agents\/([^/]+)$/, (m, b) => {
    const a = db.agents.find((x) => x.id === m[1]);
    if (!a) throw new ApiError(404, "not_found", "That AI employee was not found.");
    Object.assign(a, b, { capabilities: { ...a.capabilities, ...(b.capabilities ?? {}) }, updatedAt: iso() });
    emit({ type: "member.updated", member: { type: "agent", agent: a } });
    return a;
  }],
  ["DELETE", /^\/api\/agents\/([^/]+)$/, (m) => {
    const i = db.agents.findIndex((x) => x.id === m[1]);
    if (i >= 0) db.agents.splice(i, 1);
    return { ok: true };
  }],
  ["GET", /^\/api\/agents\/([^/]+)\/runtime$/, (m) => db.runtimes[m[1]!] ?? { kind: "docker", state: "missing", desktop: false }],
  ["POST", /^\/api\/agents\/([^/]+)\/runtime\/(start|stop|reset)$/, (m) => {
    const id = m[1]!;
    const a = db.agents.find((x) => x.id === id);
    const kind = a?.runtime ?? "docker";
    const desktop = kind === "docker" && !!a?.capabilities.desktop;
    if (m[2] === "stop") db.runtimes[id] = { kind, state: "stopped", desktop: false };
    else {
      db.runtimes[id] = { kind, state: "starting", desktop: false };
      setTimeout(() => {
        db.runtimes[id] = { kind, state: "running", desktop };
        emit({ type: "agent.status", agentId: id, status: a?.status ?? "idle", runtime: db.runtimes[id] });
      }, 1800);
    }
    return db.runtimes[id];
  }],
  ["GET", /^\/api\/agents\/([^/]+)\/mcp$/, (m) => db.mcpServers.filter((s) => s.agentId === m[1])],
  ["POST", /^\/api\/agents\/([^/]+)\/mcp$/, (m, b: McpServerInput) => {
    const s = { id: db.newId(), agentId: m[1]!, name: b.name, transport: b.transport, command: b.command, args: b.args, url: b.url, envKeys: Object.keys(b.env ?? {}), headerKeys: Object.keys(b.headers ?? {}), enabled: b.enabled ?? true, createdAt: iso() };
    db.mcpServers.push(s);
    return s;
  }],
  ["PATCH", /^\/api\/agents\/([^/]+)\/mcp\/([^/]+)$/, (m, b: Partial<McpServerInput>) => {
    const s = db.mcpServers.find((x) => x.id === m[2]);
    if (!s) throw new ApiError(404, "not_found", "That connection no longer exists.");
    const merge = (keys: string[], rec?: Record<string, string>) => {
      if (!rec) return keys;
      const set = new Set(keys);
      for (const [k, v] of Object.entries(rec)) v ? set.add(k) : set.delete(k);
      return [...set];
    };
    Object.assign(s, { name: b.name ?? s.name, transport: b.transport ?? s.transport, command: b.command ?? s.command, args: b.args ?? s.args, url: b.url ?? s.url, enabled: b.enabled ?? s.enabled });
    s.envKeys = merge(s.envKeys, b.env);
    s.headerKeys = merge(s.headerKeys, b.headers);
    return s;
  }],
  ["DELETE", /^\/api\/agents\/([^/]+)\/mcp\/([^/]+)$/, (m) => {
    const i = db.mcpServers.findIndex((x) => x.id === m[2]);
    if (i >= 0) db.mcpServers.splice(i, 1);
    return { ok: true };
  }],
  ["GET", /^\/api\/agents\/([^/]+)\/connectors$/, (m) => db.connectors.filter((c) => c.agentId === m[1])],
  ["POST", /^\/api\/agents\/([^/]+)\/connectors$/, (m, b: AgentConnectorInput) => {
    const secrets = Object.values(b.secrets ?? {});
    const c: AgentConnector = {
      id: db.newId(), agentId: m[1]!, platform: b.platform, enabled: b.enabled ?? true, configured: secrets.length > 0 && secrets.every(Boolean),
      status: "stopped", config: {}, createdAt: iso(),
    };
    connectorConfig(c, b.config);
    db.connectors.push(c);
    setTimeout(() => startConnector(c, secrets.some((t) => t.length < 12)), 200);
    return c;
  }],
  ["PATCH", /^\/api\/agents\/([^/]+)\/connectors\/([^/]+)$/, (m, b: Partial<AgentConnectorInput>) => {
    const c = db.connectors.find((x) => x.id === m[2]);
    if (!c) throw new ApiError(404, "not_found", "That bot no longer exists.");
    if (b.enabled !== undefined) c.enabled = b.enabled;
    const secrets = Object.values(b.secrets ?? {});
    if (secrets.some((v) => v === "")) c.configured = false;
    else if (secrets.length) c.configured = true;
    connectorConfig(c, b.config as Record<string, unknown> | undefined);
    setTimeout(() => startConnector(c, secrets.some((t) => t && t.length < 12)), 200);
    return c;
  }],
  ["DELETE", /^\/api\/agents\/([^/]+)\/connectors\/([^/]+)$/, (m) => {
    const i = db.connectors.findIndex((x) => x.id === m[2]);
    if (i >= 0) db.connectors.splice(i, 1);
    return { ok: true };
  }],
  ["GET", /^\/api\/calls(?:\?.*)?$/, () => [...db.calls].sort((a, b) => b.startedAt.localeCompare(a.startedAt))],
  ["POST", /^\/api\/agents\/([^/]+)\/call$/, (m, b) => {
    if (!phoneView().configured) throw new ApiError(409, "phone_not_configured", phoneView().reason ?? "Phone calls aren't set up.");
    const u = db.users.find((x) => x.id === b.userId);
    if (!u?.phone) throw new ApiError(400, "no_phone", "That person hasn't added a phone number to their profile.");
    const c: PhoneCall = {
      id: db.newId(), agentId: m[1]!, userId: u.id, direction: "outbound", number: u.phone, status: "queued",
      reason: b.reason, transcript: [], startedAt: iso(), endedAt: null, costUsd: null,
    };
    db.calls.push(c);
    const step = (ms: number, fn: () => void) => setTimeout(() => (fn(), emitCall(c)), ms);
    step(1500, () => (c.status = "ringing"));
    step(4500, () => {
      c.status = "in-progress";
      c.transcript.push({ speaker: "agent", text: `Hei ${u.name.split(" ")[0]}, täällä tekoälyavustaja. ${b.reason}`, at: iso() });
    });
    step(7500, () => c.transcript.push({ speaker: "person", text: "Selvä, kiitos. Hoidetaan se huomenna.", at: iso() }));
    step(10000, () => {
      c.status = "completed";
      c.endedAt = iso();
      c.costUsd = 0.12;
    });
    return c;
  }],
  ["GET", /^\/api\/settings\/phone$/, () => phoneView()],
  ["PATCH", /^\/api\/settings\/phone$/, (_m, b: Record<string, string | number>) => {
    if (b.language !== undefined && !/^([a-z]{2,3}(-[A-Za-z0-9]{2,8})*|multi)$/.test(String(b.language))) {
      throw new ApiError(400, "bad_request", "Enter a language code like fi-FI or en-US.");
    }
    Object.assign(db.phoneOptions, b);
    return phoneView();
  }],
  ["GET", /^\/api\/me\/sudo$/, () => (requireIndividual(), db.sudo)],
  ["PUT", /^\/api\/me\/sudo$/, (_m, b) => {
    requireIndividual();
    if (!b.password && !db.sudo.set) throw new ApiError(400, "password_required", "Enter your sudo password.");
    Object.assign(db.sudo, { set: true, policy: b.policy ?? "ask", updatedAt: iso() });
    return db.sudo;
  }],
  ["DELETE", /^\/api\/me\/sudo$/, () => (requireIndividual(), Object.assign(db.sudo, { set: false, policy: "ask", updatedAt: null }), { ok: true })],
  ["GET", /^\/api\/approvals$/, () => db.approvals.filter((a) => a.status === "pending")],
  ["POST", /^\/api\/approvals\/([^/]+)$/, (m, b) => {
    const a = db.approvals.find((x) => x.id === m[1]);
    if (!a) throw new ApiError(404, "not_found", "That approval request has expired.");
    a.status = b.decision === "allow" ? "allowed" : "denied";
    a.decidedBy = db.ME;
    emit({ type: "approval.resolved", approval: a });
    if (a.status === "allowed") {
      const theo = db.agents.find((x) => x.id === a.agentId)!;
      setTimeout(() => void runAgent(theo, a.channelId, null, "migration go ahead", 0), 600);
    }
    return a;
  }],
  ["GET", /^\/api\/usage\?(.*)$/, (m) => {
    const q = new URLSearchParams(m[1]);
    return db.usageRows(q.get("from") ?? "", q.get("to") ?? "");
  }],
  ["GET", /^\/api\/settings$/, () => db.settings],
  ["PATCH", /^\/api\/settings$/, (_m, b) => {
    if (b.workspaceName !== undefined) db.settings.workspaceName = b.workspaceName;
    if (b.defaultModel) db.settings.defaultModel = b.defaultModel;
    if (b.agentHopLimit !== undefined) db.settings.agentHopLimit = b.agentHopLimit;
    if (b.anthropicApiKey !== undefined) db.settings.anthropicKeySet = b.anthropicApiKey !== "";
    if (b.phone) {
      db.settings.phone.provider = b.phone.provider ?? db.settings.phone.provider;
      db.settings.phone.number = b.phone.number ?? db.settings.phone.number;
      if (b.phone.authToken || b.phone.apiKey) db.settings.phone.configured = true;
      if (db.settings.phone.provider === "none") db.settings.phone.configured = false;
    }
    return db.settings;
  }],
];

export function createMockTransport(): Transport {
  return {
    async request(method, path, body) {
      await sleep(80 + Math.random() * 120);
      for (const [m, re, handler] of routes) {
        if (m !== method) continue;
        const match = path.match(re);
        if (match) return structuredClone(handler(match, body ?? {}));
      }
      throw new ApiError(404, "not_found", `Mock: no route for ${method} ${path}`);
    },
    openSocket() {
      return new MockSocket();
    },
  };
}
