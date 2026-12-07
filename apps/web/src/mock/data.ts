import type { Agent, AgentActivity, AgentConnector, Approval, Channel, Invite, McpServer, Message, PhoneCall, RuntimeInfo, Settings, SudoStatus, UsageRow, User } from "@openbot/shared";

let seq = 0;
/** Time-sortable id like the server's: base36 timestamp + counter. */
export function newId(time = Date.now()): string {
  seq = (seq + 1) % 1296;
  return time.toString(36).padStart(10, "0") + seq.toString(36).padStart(2, "0") + Math.random().toString(36).slice(2, 16).padEnd(14, "0");
}

const now = Date.now();
const min = 60_000;
const hour = 60 * min;
const day = 24 * hour;
const iso = (t: number) => new Date(t).toISOString();

export const ME = "u_maria";

export const users: User[] = [
  { id: ME, email: "maria@northwind.dev", name: "Maria Lind", handle: "maria", role: "owner", title: "Head of product", phone: "+358401234567", avatarColor: "#5B7FA6", createdAt: iso(now - 90 * day), disabled: false, online: true },
  { id: "u_jonas", email: "jonas@northwind.dev", name: "Jonas Berg", handle: "jonas", role: "admin", title: "Engineering lead", phone: "+358405550123", avatarColor: "#B07D4F", createdAt: iso(now - 80 * day), disabled: false, online: true },
  { id: "u_sofia", email: "sofia@northwind.dev", name: "Sofia Ahonen", handle: "sofia", role: "member", title: "Marketing manager", avatarColor: "#A86A72", createdAt: iso(now - 60 * day), disabled: false, online: false },
];

export const agents: Agent[] = [
  {
    id: "a_ada", name: "Ada", handle: "ada", title: "Research analyst", avatarColor: "#4F8A78", ownerId: ME, visibility: "workspace",
    model: "claude-opus-5-5", effort: "high",
    instructions: "You research markets, competitors and technical topics for Northwind. Cite sources with links. Keep summaries short, then offer detail.",
    runtime: "docker", capabilities: { desktop: true, web: true, shell: true, phone: true }, status: "idle", createdAt: iso(now - 40 * day), updatedAt: iso(now - 2 * day),
  },
  {
    id: "a_theo", name: "Theo", handle: "theo", title: "Software engineer", avatarColor: "#8D6AA8", ownerId: "u_jonas", visibility: "workspace",
    model: "claude-opus-5-5", effort: "xhigh",
    instructions: "You work on the Northwind booking app (TypeScript, Postgres). Write tests first, keep pull requests small, and ask before touching production.",
    runtime: "docker", capabilities: { desktop: true, web: true, shell: true, phone: false }, status: "idle", createdAt: iso(now - 35 * day), updatedAt: iso(now - day),
  },
  {
    id: "a_rune", name: "Rune", handle: "rune", title: "Customer support", avatarColor: "#A8925A", ownerId: "u_sofia", visibility: "workspace",
    model: "claude-sonnet-5-5", effort: "medium",
    instructions: "Answer customer questions about bookings and refunds in the customer's language. Escalate refunds over 200 EUR to @maria.",
    runtime: "local", capabilities: { desktop: false, web: true, shell: false, phone: false }, status: "idle", createdAt: iso(now - 20 * day), updatedAt: iso(now - 5 * day),
  },
];

export const runtimes: Record<string, RuntimeInfo> = {
  a_ada: { kind: "docker", state: "running", desktop: true },
  a_theo: { kind: "docker", state: "stopped", desktop: false },
  a_rune: { kind: "local", state: "running", desktop: false, detail: "Folder: ~/OpenBot/agents/rune" },
};

const member = (type: "user" | "agent", id: string, role: "owner" | "member" = "member") => ({ type, id, role, joinedAt: iso(now - 30 * day) });

export const channels: Channel[] = [
  {
    id: "c_general", kind: "channel", name: "general", topic: "Company-wide news and questions", isPrivate: false, createdBy: ME, createdAt: iso(now - 90 * day), archived: false,
    members: [member("user", ME, "owner"), member("user", "u_jonas"), member("user", "u_sofia"), member("agent", "a_ada"), member("agent", "a_rune")],
    unreadCount: 0, mentionCount: 0, lastMessageAt: null, lastReadId: null,
  },
  {
    id: "c_eng", kind: "channel", name: "engineering", topic: "Booking app, infrastructure and releases", isPrivate: false, createdBy: "u_jonas", createdAt: iso(now - 80 * day), archived: false,
    members: [member("user", ME), member("user", "u_jonas", "owner"), member("agent", "a_theo"), member("agent", "a_ada")],
    unreadCount: 0, mentionCount: 0, lastMessageAt: null, lastReadId: null,
  },
  {
    id: "c_launch", kind: "channel", name: "launch", topic: "Spring launch: pricing page, press kit, onboarding emails", isPrivate: true, createdBy: ME, createdAt: iso(now - 30 * day), archived: false,
    members: [member("user", ME, "owner"), member("user", "u_sofia"), member("agent", "a_ada")],
    unreadCount: 3, mentionCount: 1, lastMessageAt: null, lastReadId: null,
  },
  {
    id: "g_war", kind: "group", name: null, topic: "", isPrivate: true, createdBy: ME, createdAt: iso(now - 10 * day), archived: false,
    members: [member("user", ME, "owner"), member("user", "u_jonas"), member("agent", "a_theo"), member("agent", "a_ada")],
    unreadCount: 0, mentionCount: 0, lastMessageAt: null, lastReadId: null,
  },
  {
    id: "d_jonas", kind: "dm", name: null, topic: "", isPrivate: true, createdBy: ME, createdAt: iso(now - 50 * day), archived: false,
    members: [member("user", ME), member("user", "u_jonas")],
    unreadCount: 1, mentionCount: 0, lastMessageAt: null, lastReadId: null,
  },
  {
    id: "d_ada", kind: "dm", name: null, topic: "", isPrivate: true, createdBy: ME, createdAt: iso(now - 40 * day), archived: false,
    members: [member("user", ME), member("agent", "a_ada")],
    unreadCount: 0, mentionCount: 0, lastMessageAt: null, lastReadId: null,
  },
];

export const messages: Message[] = [];
export const approvals: Approval[] = [];

function act(kind: AgentActivity["kind"], label: string, at: number, detail?: string): AgentActivity {
  return { id: newId(at), kind, label, detail, at: iso(at) };
}

function add(channelId: string, author: { type: "user" | "agent" | "system"; id: string }, text: string, t: number, extra: Partial<Message> = {}): Message {
  const m: Message = {
    id: newId(t), channelId, threadRootId: null, author, text, status: "complete", metadata: {}, createdAt: iso(t), editedAt: null, deleted: false, ...extra,
  };
  messages.push(m);
  return m;
}

const U = (id: string) => ({ type: "user" as const, id });
const A = (id: string) => ({ type: "agent" as const, id });

/* #general */
add("c_general", U("u_sofia"), "Morning all. The new office wifi password is on the kitchen board, and lunch on Friday is on us.", now - day - 5 * hour);
add("c_general", U("u_jonas"), "Thanks Sofia. Reminder that the booking app freeze starts Thursday at 18:00.", now - day - 4 * hour);
add("c_general", U(ME), "@ada can you put together a one-paragraph summary of what competitors launched this month? Something we can read in standup.", now - 3 * hour);
{
  const t = now - 3 * hour + 40_000;
  add("c_general", A("a_ada"), [
    "Here is this month's short version:",
    "",
    "- **Bookly** shipped group bookings with split payments. Their pricing page now leads with it.",
    "- **Reservio** cut its starter plan to 9 EUR and added a free tier for single-location businesses.",
    "- **Timely** launched an AI receptionist that answers calls, but reviews say it struggles with rescheduling.",
    "",
    "The common thread is lower entry prices. I can draft a comparison table if that helps for the launch pricing discussion.",
  ].join("\n"), t, {
    metadata: {
      activity: [
        act("search", "Searching the web for booking software launches this month", t - 38_000),
        act("fetch", "Reading bookly.com/blog", t - 31_000, "Group bookings with split payments"),
        act("fetch", "Reading reservio.com/pricing", t - 24_000),
        act("fetch", "Reading techcrunch.com", t - 17_000, "Timely raises Series B"),
        act("thinking", "Comparing pricing changes", t - 9_000),
      ],
      costUsd: 0.184, durationMs: 41_000,
    },
  });
}
add("c_general", U("u_sofia"), "That is really useful. Yes please on the table, @ada.", now - 2 * hour - 50 * min);

/* #engineering */
add("c_eng", U("u_jonas"), "Checkout is timing out for some users in Safari. I see `ERR_TIMED_OUT` on `/api/checkout/confirm` in the logs.", now - day - 2 * hour);
const engRoot = add("c_eng", U(ME), "@theo can you look into the checkout timeout Jonas mentioned? Start with the confirm endpoint.", now - day - hour - 50 * min);
{
  const t = now - day - hour - 44 * min;
  add("c_eng", A("a_theo"), [
    "Found it. The confirm handler awaits the receipt email before responding, and the mail provider sometimes takes 20+ seconds.",
    "",
    "The fix moves the email to the job queue so the response returns right away:",
    "",
    "```ts",
    "export async function confirmCheckout(req: Request, res: Response) {",
    "  const booking = await bookings.confirm(req.params.id, req.user.id);",
    "  // Send the receipt in the background instead of blocking the response.",
    "  await queue.enqueue(\"send-receipt\", { bookingId: booking.id });",
    "  res.json({ booking });",
    "}",
    "```",
    "",
    "I added a test that fails if `confirmCheckout` waits on the mailer. All 214 tests pass. The branch is `fix/checkout-timeout`; want me to open a pull request?",
  ].join("\n"), t, {
    metadata: {
      activity: [
        act("shell", "Running git pull", t - 6 * min),
        act("file", "Reading src/api/checkout.ts", t - 5 * min - 30_000),
        act("shell", "Running npm test -- checkout", t - 5 * min, "3 passed"),
        act("thinking", "Tracing the request path", t - 4 * min),
        act("file", "Editing src/api/checkout.ts", t - 3 * min),
        act("file", "Writing test/checkout.test.ts", t - 2 * min - 20_000),
        act("shell", "Running npm test", t - 90_000, "214 passed"),
        act("shell", "Running git push -u origin fix/checkout-timeout", t - 30_000),
      ],
      costUsd: 0.412, durationMs: 6 * min + 12_000,
    },
    replyCount: 2,
    lastReplyAt: iso(now - day - hour - 20 * min),
  });
}
{
  const root = messages[messages.length - 1]!;
  add("c_eng", U("u_jonas"), "Nice catch. Yes, open the PR and tag me.", now - day - hour - 30 * min, { threadRootId: root.id });
  add("c_eng", A("a_theo"), "Done: pull request #482 is open and you are the reviewer.", now - day - hour - 20 * min, { threadRootId: root.id, metadata: { costUsd: 0.021, durationMs: 9000 } });
}
void engRoot;
add("c_eng", U("u_jonas"), "Merged and deployed. Safari checkouts look normal again.", now - 5 * hour);
add("c_eng", U(ME), "@theo while you are in there, can you check why the staging build got slower this week? It went from 4 to 9 minutes.", now - 4 * min);

/* #launch */
add("c_launch", U("u_sofia"), "Draft press kit is in the shared drive. I still need product screenshots in light mode.", now - 26 * hour);
add("c_launch", U(ME), "I'll get those to you tomorrow.", now - 25 * hour);
const launchReadId = messages[messages.length - 1]!.id;
add("c_launch", A("a_ada"), "I reviewed the pricing page copy against the three competitor pages. Two suggestions: lead with the free tier, and move the FAQ above the fold on mobile.", now - 50 * min, {
  metadata: { activity: [act("fetch", "Reading northwind.dev/pricing", now - 52 * min), act("fetch", "Reading bookly.com/pricing", now - 51 * min)], costUsd: 0.09, durationMs: 70_000 },
});
add("c_launch", U("u_sofia"), "Agree on the free tier. @maria can you sign off on the copy by Wednesday?", now - 30 * min);
add("c_launch", U("u_sofia"), "Also: should onboarding emails go out from the founders or from the team address?", now - 28 * min);
channels.find((c) => c.id === "c_launch")!.lastReadId = launchReadId;

/* group chat: Maria, Jonas, Theo, Ada */
add("g_war", U(ME), "Let's use this group for the database migration. @theo what is the plan?", now - 2 * hour);
add("g_war", A("a_theo"), [
  "Plan for moving bookings to the new schema:",
  "",
  "1. Add the new columns (no downtime).",
  "2. Backfill in batches of 5,000 rows.",
  "3. Switch reads behind a feature flag.",
  "4. Drop the old columns next week.",
  "",
  "| Step | Estimated time | Risk |",
  "| --- | --- | --- |",
  "| Add columns | 1 min | Low |",
  "| Backfill | 25 min | Medium |",
  "| Switch reads | 5 min | Low |",
].join("\n"), now - 2 * hour + 50_000, { metadata: { activity: [act("file", "Reading db/schema.sql", now - 2 * hour + 10_000), act("thinking", "Planning the migration", now - 2 * hour + 30_000)], costUsd: 0.12, durationMs: 48_000 } });
add("g_war", U("u_jonas"), "Looks right. @ada can you check how long the backfill took for others on Postgres 17 with similar row counts?", now - 100 * min);
add("g_war", A("a_ada"), "Public reports for 10 to 20 million rows range from 15 to 40 minutes with batched updates. Theo's 25 minutes is a reasonable estimate. The main risk is lock contention on `bookings_pkey`, so keep batches small.", now - 98 * min, {
  metadata: { activity: [act("search", "Searching the web for Postgres 17 batched backfill duration", now - 99 * min), act("fetch", "Reading postgresql.org/docs", now - 99 * min + 15_000)], costUsd: 0.07, durationMs: 31_000 },
});
add("g_war", U(ME), "Good. @theo go ahead on staging.", now - 20 * min);
{
  const t = now - 18 * min;
  const approval: Approval = {
    id: "ap_1", agentId: "a_theo", channelId: "g_war", tool: "Bash",
    summary: "Run the schema migration on the staging database (adds 3 columns to bookings).",
    input: { command: "npm run db:migrate -- --env staging --step add-columns" },
    status: "pending", decidedBy: null, createdAt: iso(t),
  };
  approvals.push(approval);
  add("g_war", A("a_theo"), "Ready to start step 1 on staging. This touches a shared database, so I need a go-ahead first.", t, {
    metadata: { approvalId: "ap_1", activity: [act("shell", "Running npm run db:migrate -- --dry-run", t - 40_000, "3 statements"), act("approval", "Waiting for approval to migrate staging", t)] },
  });
}

/* DM Jonas */
add("d_jonas", U("u_jonas"), "Do you have 15 minutes after lunch to go over the Q3 roadmap?", now - 3 * hour);
add("d_jonas", U(ME), "Yes, 13:30 works.", now - 2 * hour - 55 * min);
add("d_jonas", U("u_jonas"), "Great, I'll send an invite. I'd like Theo to own the reporting dashboard.", now - 12 * min);
channels.find((c) => c.id === "d_jonas")!.lastReadId = messages[messages.length - 2]!.id;

/* DM Ada: long markdown answer */
add("d_ada", U(ME), "Can you explain how we should think about pricing tiers for the spring launch? Keep it practical.", now - day - 3 * hour);
{
  const t = now - day - 3 * hour + 95_000;
  add("d_ada", A("a_ada"), [
    "## Pricing tiers for the spring launch",
    "",
    "Short answer: **three tiers, one obvious default, and a free plan that limits volume rather than features.**",
    "",
    "### What the market is doing",
    "",
    "Most booking tools now compete on entry price. A free tier is becoming expected for single-location businesses, and paid plans differentiate on team size and integrations.",
    "",
    "### Recommendation",
    "",
    "1. **Free**: 1 location, 1 staff calendar, up to 50 bookings a month. Northwind branding on the booking page.",
    "2. **Team** (19 EUR per location per month): unlimited bookings, up to 10 staff, reminders by SMS, no branding. Make this the highlighted plan.",
    "3. **Business** (49 EUR per location per month): everything in Team, plus multi-location reporting, API access and priority support.",
    "",
    "### Why limit volume, not features",
    "",
    "- People try the real product, so the upgrade moment is natural: they hit 50 bookings because it is working.",
    "- Support costs stay low because free accounts are small.",
    "",
    "> Price anchoring works best when the middle plan is visibly the best value. Show the per-booking cost under each plan.",
    "",
    "### Next steps",
    "",
    "- [x] Competitor price check (done, see the table in #launch)",
    "- [ ] Decide on annual discount: I suggest 2 months free",
    "- [ ] Test the page with five existing customers",
    "",
    "Sources: [Reservio pricing](https://reservio.com/pricing), [Bookly pricing](https://bookly.com/pricing).",
  ].join("\n"), t, {
    metadata: {
      activity: [
        act("thinking", "Reviewing what we know about Northwind's customers", t - 90_000),
        act("search", "Searching the web for booking software pricing 2026", t - 80_000),
        act("fetch", "Reading reservio.com/pricing", t - 70_000),
        act("fetch", "Reading bookly.com/pricing", t - 62_000),
        act("fetch", "Reading timely.com/pricing", t - 55_000),
        act("desktop", "Opening the pricing calculator in the browser", t - 46_000),
        act("desktop", "Clicking 'Compare plans' on the desktop", t - 40_000),
        act("file", "Writing notes/pricing-comparison.md", t - 25_000),
        act("thinking", "Drafting the recommendation", t - 12_000),
      ],
      costUsd: 0.356, durationMs: 95_000,
    },
  });
}
add("d_ada", U(ME), "Perfect, thank you. Let's go with this.", now - day - 2 * hour);

for (const c of channels) {
  const last = messages.filter((m) => m.channelId === c.id && !m.threadRootId).at(-1);
  c.lastMessageAt = last?.createdAt ?? null;
  if (!c.lastReadId && c.unreadCount === 0) c.lastReadId = last?.id ?? null;
}

export const settings: Settings = {
  workspaceName: "Northwind",
  defaultModel: "claude-opus-5-5",
  agentHopLimit: 4,
  anthropicKeySet: true,
  phone: { provider: "twilio", number: "+358753254400", configured: true },
};

export const invites: Invite[] = [
  { id: "inv_1", email: "erik@northwind.dev", role: "member", createdBy: ME, createdAt: iso(now - 2 * day), expiresAt: iso(now + 5 * day), acceptedAt: null },
  { id: "inv_2", email: null, role: "member", createdBy: "u_jonas", createdAt: iso(now - day), expiresAt: iso(now + 6 * day), acceptedAt: null },
];

export const mcpServers: McpServer[] = [
  { id: "mcp_1", agentId: "a_theo", name: "github", transport: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], envKeys: ["GITHUB_TOKEN"], headerKeys: [], enabled: true, createdAt: iso(now - 20 * day) },
  { id: "mcp_2", agentId: "a_theo", name: "sentry", transport: "http", url: "https://mcp.sentry.dev/mcp", envKeys: [], headerKeys: ["Authorization"], enabled: true, createdAt: iso(now - 10 * day) },
  { id: "mcp_3", agentId: "a_ada", name: "notion", transport: "http", url: "https://mcp.notion.com/mcp", envKeys: [], headerKeys: ["Authorization"], enabled: false, createdAt: iso(now - 5 * day) },
];

export const connectors: AgentConnector[] = [
  {
    id: "con_1", agentId: "a_ada", platform: "discord", enabled: true, configured: true, status: "connected",
    detail: "Connected as Ada#4821. Invite it to a server: https://discord.com/oauth2/authorize?client_id=1318273645501829120&scope=bot&permissions=274877975616",
    config: { allowedUserIds: ["123456789012345678", "223456789012345678"], requireMention: true, model: "claude-sonnet-5-5" }, createdAt: iso(now - 12 * day),
  },
  {
    id: "con_2", agentId: "a_ada", platform: "telegram", enabled: true, configured: true, status: "error",
    detail: "Telegram rejected the token. Paste a new one from @BotFather.",
    config: { requireMention: true }, createdAt: iso(now - 6 * day),
  },
  {
    id: "con_3", agentId: "a_theo", platform: "slack", enabled: false, configured: true, status: "stopped",
    config: { allowedChannelIds: ["C012AB3CD"], requireMention: false }, createdAt: iso(now - 3 * day),
  },
];

export const calls: PhoneCall[] = [
  {
    id: "call_1", agentId: "a_ada", userId: ME, direction: "outbound", number: "+358401234567", status: "completed",
    reason: "The competitor price check is done and the pricing page needs your decision on the annual discount.",
    transcript: [], startedAt: iso(now - day - 3 * hour), endedAt: iso(now - day - 3 * hour + 4 * min), costUsd: 0.46,
  },
  {
    id: "call_2", agentId: "a_ada", userId: "u_jonas", direction: "outbound", number: "+358405550123", status: "no-answer",
    reason: "Ask whether the staging migration can run tonight.", transcript: [], startedAt: iso(now - 3 * day), endedAt: iso(now - 3 * day + min), costUsd: 0,
  },
];

export const phoneOptions = {
  inboundAgentId: "a_ada",
  language: "fi-FI",
  ttsProvider: "Google",
  voice: "fi-FI-Wavenet-A",
  transcriptionProvider: "Google",
  model: "claude-sonnet-5-5",
  maxCallMinutes: 15,
  maxCallsPerAgentPerHour: 10,
} as Record<string, string | number | undefined>;

export const sudo: SudoStatus = { set: true, policy: "ask", updatedAt: iso(now - 9 * day) };

/** 90 days of plausible usage, deterministic. */
export function usageRows(from: string, to: string): UsageRow[] {
  const rows: UsageRow[] = [];
  let seed = 7;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const pairs: [string, string, string, number][] = [
    [ME, "a_ada", "claude-opus-5-5", 1],
    ["u_jonas", "a_theo", "claude-opus-5-5", 1.6],
    [ME, "a_theo", "claude-opus-5-5", 0.5],
    ["u_sofia", "a_rune", "claude-sonnet-5-5", 0.7],
    ["u_sofia", "a_ada", "claude-opus-5-5", 0.4],
  ];
  for (let i = 89; i >= 0; i--) {
    const d = new Date(now - i * day);
    const dayStr = d.toISOString().slice(0, 10);
    const weekend = d.getDay() === 0 || d.getDay() === 6;
    for (const [u, a, model, w] of pairs) {
      const base = (weekend ? 0.15 : 1) * w * (0.4 + rnd() * 1.2) * (1 + (89 - i) / 120);
      const input = Math.round(base * 380_000);
      const output = Math.round(base * 42_000);
      const cacheRead = Math.round(base * 900_000);
      const opus = model.includes("opus");
      const cost = (input * (opus ? 5 : 3) + output * (opus ? 25 : 15) + cacheRead * (opus ? 0.5 : 0.3)) / 1_000_000;
      rows.push({ day: dayStr, userId: u, agentId: a, model, inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: Math.round(base * 30_000), requests: Math.round(base * 40), costUsd: Math.round(cost * 1000) / 1000 });
    }
  }
  return rows.filter((r) => r.day >= from && r.day <= to);
}
