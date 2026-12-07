import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { Agent, Message } from "@openbot/shared";
import { reply, startAgentServer, success, textEvents, type AgentTestServer, type Script } from "./fakes.js";

type Person = { id: string; cookie: string; handle: string };

describe("orchestrator triggers", () => {
  let s: AgentTestServer;
  let ana: Person;
  let bo: Person;
  let alpha: Agent;
  let beta: Agent;
  let channelId: string;

  before(async () => {
    s = await startAgentServer({ mode: "enterprise" });
    ana = await s.addUser({ name: "Ana Virtanen", handle: "ana", role: "admin" });
    bo = await s.addUser({ name: "Bo", handle: "bo" });
    alpha = s.context.agents.create({ name: "Alpha", handle: "alpha", ownerId: ana.id, runtime: "docker" });
    beta = s.context.agents.create({ name: "Beta", handle: "beta", ownerId: ana.id, runtime: "docker" });
    const ch = await s.api("POST", "/api/channels", {
      cookie: ana.cookie,
      body: {
        kind: "channel",
        name: "team",
        members: [
          { type: "user", id: bo.id },
          { type: "agent", id: alpha.id },
          { type: "agent", id: beta.id },
        ],
      },
    });
    channelId = ch.body.id;
  });
  after(() => s.cleanup());
  beforeEach(() => {
    s.query.calls = [];
    s.events.length = 0;
  });

  const post = async (cookie: string, chId: string, text: string, threadRootId?: string): Promise<Message> => {
    const res = await s.api("POST", `/api/channels/${chId}/messages`, { cookie, body: { text, threadRootId } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body as Message;
  };
  const agentMessages = (chId: string, agentId?: string) =>
    s.context.db
      .all<{ id: string; author_id: string; text: string; status: string; thread_root_id: string | null; metadata: string }>(
        "SELECT * FROM messages WHERE channel_id = ? AND author_type = 'agent' ORDER BY id",
        chId,
      )
      .filter((m) => !agentId || m.author_id === agentId);

  test("a DM with an agent gets a streamed reply with a work trail", async () => {
    const dm = await s.api("POST", "/api/channels", { cookie: bo.cookie, body: { kind: "dm", members: [{ type: "agent", id: alpha.id }] } });
    s.query.push(reply("Hello Bo, all tests pass.", { tools: [["Bash", { command: "npm test" }], ["Read", { file_path: "/home/agent/work/src/app.ts" }]] }));
    const msg = await post(bo.cookie, dm.body.id, "Can you run the tests?");
    await s.settle();

    assert.equal(s.query.calls.length, 1);
    const call = s.query.calls[0]!;
    assert.match(call.prompt, /Can you run the tests\?/);
    assert.match(call.prompt, /Bo \(@bo, person\)/);
    assert.equal(call.options.model, "claude-opus-5-5");
    assert.deepEqual(call.options.thinking, { type: "adaptive" });
    assert.equal(call.options.includePartialMessages, true);
    assert.deepEqual(call.options.settingSources, []);
    assert.equal(call.options.strictMcpConfig, true);
    assert.equal(call.options.cwd, "/home/agent/work");
    assert.equal(call.options.resume, undefined);
    assert.equal(call.options.env?.ANTHROPIC_API_KEY, undefined, "the real key never reaches Claude Code");
    assert.equal(call.options.env?.ANTHROPIC_AUTH_TOKEN?.startsWith("run-"), true);
    assert.ok(call.options.mcpServers?.openbot);
    assert.ok(call.options.mcpServers?.desktop === undefined, "desktop tools need the desktop capability");
    const sp = call.options.systemPrompt as { type: string; append: string };
    assert.equal(sp.type, "preset");
    assert.match(sp.append, /You are Alpha \(@alpha\)/);
    assert.match(sp.append, /OpenBot/);

    const replies = agentMessages(dm.body.id, alpha.id);
    assert.equal(replies.length, 1);
    assert.equal(replies[0]!.text, "Hello Bo, all tests pass.");
    assert.equal(replies[0]!.status, "complete");
    const meta = JSON.parse(replies[0]!.metadata);
    assert.deepEqual(
      meta.activity.map((a: { label: string }) => a.label),
      ["Running npm test", "Reading src/app.ts"],
    );
    assert.equal(meta.costUsd, 0.0123);

    const streamed = s.events.filter((e) => e.type === "message.stream").map((e) => (e as { delta: string }).delta).join("");
    assert.equal(streamed, "Hello Bo, all tests pass.");
    assert.ok(s.events.some((e) => e.type === "agent.activity" && e.activity.label === "Running npm test"));
    assert.ok(s.events.some((e) => e.type === "agent.status" && e.status === "working"));
    assert.equal(s.context.agents.get(alpha.id)!.status, "idle");
    assert.equal(s.runtimes.released, s.runtimes.launches.length);
    assert.equal(s.runtimes.launches.at(-1)!.userId, bo.id);

    const run = s.context.db.get<{ status: string; cost_usd: number; trigger_message_id: string }>("SELECT * FROM agent_runs WHERE reply_message_id = ?", replies[0]!.id)!;
    assert.equal(run.status, "complete");
    assert.equal(run.cost_usd, 0.0123);
    assert.equal(run.trigger_message_id, msg.id);
    assert.equal(s.services.runner.getSession(alpha.id, dm.body.id, null), "11111111-2222-3333-4444-555555555555");

    // The next message resumes the session and only sends what's new.
    s.query.push(reply("Sure."));
    await post(bo.cookie, dm.body.id, "Thanks! Now deploy it.");
    await s.settle();
    const second = s.query.calls[1]!;
    assert.equal(second.options.resume, "11111111-2222-3333-4444-555555555555");
    assert.match(second.prompt, /Now deploy it/);
    assert.doesNotMatch(second.prompt, /run the tests/);
  });

  test("in a channel only mentioned agents answer", async () => {
    await post(ana.cookie, channelId, "Morning everyone");
    await s.settle();
    assert.equal(s.query.calls.length, 0);

    s.query.push(reply("On it."));
    await post(ana.cookie, channelId, "@beta can you summarize the plan?");
    await s.settle();
    assert.equal(s.query.calls.length, 1);
    assert.equal(s.runtimes.launches.at(-1)!.agent.id, beta.id);
    assert.match(s.query.calls[0]!.prompt, /Members:/);
    assert.match(s.query.calls[0]!.prompt, /Alpha \(@alpha\): AI agent/);
    assert.match(s.query.calls[0]!.prompt, /Ana Virtanen \(@ana\): person, admin/);
    assert.match(s.query.calls[0]!.prompt, /Morning everyone/, "a new session gets recent history");
  });

  test("a thread reply goes to the agent the person is talking with", async () => {
    s.query.push(reply("Here is the summary."));
    const root = await post(bo.cookie, channelId, "@alpha what changed this week?");
    await s.settle();
    const alphaReply = agentMessages(channelId, alpha.id).at(-1)!;
    assert.equal(alphaReply.thread_root_id, null);

    s.query.push(reply("Two things."));
    await post(bo.cookie, channelId, "Can you go deeper?", root.id);
    await s.settle();
    assert.equal(s.query.calls.length, 2);
    assert.equal(s.runtimes.launches.at(-1)!.agent.id, alpha.id);
    const threadReply = agentMessages(channelId, alpha.id).at(-1)!;
    assert.equal(threadReply.thread_root_id, root.id);
    assert.equal(s.query.calls[1]!.options.resume, undefined, "a thread is its own conversation");
    assert.match(s.query.calls[1]!.prompt, /thread/);

    // A thread started by the agent itself.
    s.query.push(reply("More."));
    await post(bo.cookie, channelId, "And the risks?", alphaReply.id);
    await s.settle();
    assert.equal(s.runtimes.launches.at(-1)!.agent.id, alpha.id);
  });

  test("agents hand off by mention, within the hop limit, and never trigger themselves", async () => {
    s.context.settings.update({ agentHopLimit: 2 });
    s.query.fallback = async function* (call) {
      const self = /You are (\w+)/.exec((call.options.systemPrompt as { append: string }).append)![1];
      const text = self === "Alpha" ? "@beta please check, and @alpha notes this." : "@alpha back to you.";
      for (const m of textEvents(text)) yield m;
      yield success(text);
    };
    await post(ana.cookie, channelId, "@alpha start the review");
    await s.settle();
    // Alpha (person asked) -> Beta (hop 1) -> Alpha (hop 2) -> limit reached.
    assert.deepEqual(
      s.runtimes.launches.slice(-3).map((l) => l.agent.handle),
      ["alpha", "beta", "alpha"],
    );
    assert.equal(s.query.calls.length, 3);
    const notice = s.context.db.get<{ text: string }>("SELECT text FROM messages WHERE channel_id = ? AND author_type = 'system' ORDER BY id DESC LIMIT 1", channelId);
    assert.match(notice!.text, /paused the hand-offs/);
    assert.match(s.query.calls[1]!.prompt, /Alpha \(@alpha, an AI agent\) mentioned you/);
    s.query.fallback = reply("OK");
    s.context.settings.update({ agentHopLimit: 4 });
  });

  test("making an agent private cuts off people who already had a DM with it", async () => {
    const ops = s.context.agents.create({ name: "Ops", handle: "ops", ownerId: ana.id, runtime: "docker" });
    const dm = await s.api("POST", "/api/channels", { cookie: bo.cookie, body: { kind: "dm", members: [{ type: "agent", id: ops.id }] } });
    assert.equal(dm.status, 201, JSON.stringify(dm.body));
    await post(bo.cookie, dm.body.id, "hello");
    await s.settle();
    assert.equal(s.query.calls.length, 1);

    s.context.agents.update(ops.id, { visibility: "private" });
    await post(bo.cookie, dm.body.id, "still there?");
    await s.settle();
    assert.equal(s.query.calls.length, 1, "Bo can't use the agent any more");
    assert.equal(agentMessages(dm.body.id, ops.id).length, 1);
  });

  test("one run per agent and conversation; follow-ups are batched", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let concurrent = 0;
    let maxConcurrent = 0;
    const slow: Script = async function* () {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await gate;
      for (const m of textEvents("first")) yield m;
      yield success("first");
      concurrent--;
    };
    const quick: Script = async function* () {
      concurrent++;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      for (const m of textEvents("second")) yield m;
      yield success("second");
      concurrent--;
    };
    s.query.push(slow, quick);
    await post(ana.cookie, channelId, "@beta one");
    await new Promise((r) => setTimeout(r, 20));
    await post(ana.cookie, channelId, "@beta two");
    await post(ana.cookie, channelId, "@beta three");
    release();
    await s.settle();
    assert.equal(s.query.calls.length, 2, "two and three are answered by one follow-up run");
    assert.equal(maxConcurrent, 1);
    assert.match(s.query.calls[1]!.prompt, /two[\s\S]*three/);
  });

  test("stopping a reply aborts the run", async () => {
    s.query.push(async function* (call) {
      for (const m of textEvents("Working on")) yield m;
      await new Promise<void>((resolve) => call.options.abortController!.signal.addEventListener("abort", () => resolve()));
      throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
    });
    await post(ana.cookie, channelId, "@alpha do a long task");
    let streaming: { id: string } | undefined;
    for (let i = 0; i < 50 && !streaming; i++) {
      await new Promise((r) => setTimeout(r, 10));
      streaming = agentMessages(channelId, alpha.id).find((m) => m.status === "streaming");
    }
    assert.ok(streaming);
    await new Promise((r) => setTimeout(r, 20));
    const stopped = await s.api("POST", `/api/messages/${streaming.id}/stop`, { cookie: ana.cookie });
    assert.equal(stopped.body.status, "stopped");
    await s.settle();
    const final = s.context.messages.get(streaming.id)!;
    assert.equal(final.status, "stopped");
    assert.equal(final.text, "Working on");
    assert.equal(s.services.runner.activeRuns(), 0);
  });

  test("errors become friendly messages", async () => {
    s.query.push(async function* () {
      yield { type: "result", subtype: "error_max_turns", is_error: true, errors: [], total_cost_usd: 0.5, session_id: "s2" } as never;
    });
    await post(ana.cookie, channelId, "@alpha big job");
    await s.settle();
    let last = agentMessages(channelId, alpha.id).at(-1)!;
    assert.equal(last.status, "error");
    assert.match(last.text, /step limit/);

    s.runtimes.failLaunch = new Error("Docker is not running");
    s.runtimes.docker = false;
    await post(ana.cookie, channelId, "@alpha again");
    await s.settle();
    last = agentMessages(channelId, alpha.id).at(-1)!;
    assert.equal(last.status, "error");
    assert.match(last.text, /Docker isn't available/);
    s.runtimes.failLaunch = null;
    s.runtimes.docker = true;
  });

  test("capabilities limit the tools", async () => {
    const quiet = s.context.agents.create({
      name: "Quiet",
      handle: "quiet",
      ownerId: ana.id,
      runtime: "docker",
      capabilities: { shell: false, web: false, desktop: true },
    });
    const dm = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "dm", members: [{ type: "agent", id: quiet.id }] } });
    await post(ana.cookie, dm.body.id, "hi");
    await s.settle();
    const o = s.query.calls.at(-1)!.options;
    assert.ok(!(o.tools as string[]).includes("Bash"));
    assert.ok(!(o.tools as string[]).includes("WebFetch"));
    assert.ok((o.disallowedTools ?? []).includes("Bash"));
    assert.ok(o.mcpServers?.desktop, "desktop tools with the desktop capability");
    const deny = await o.canUseTool!("Bash", { command: "rm -rf /" }, { signal: new AbortController().signal } as never);
    assert.equal(deny?.behavior, "deny");
    const allow = await o.canUseTool!("Read", { file_path: "a" }, { signal: new AbortController().signal } as never);
    assert.equal(allow?.behavior, "allow");
  });
});

describe("runner without an API key", () => {
  let s: AgentTestServer;
  before(async () => {
    s = await startAgentServer({ mode: "enterprise", apiKey: null });
  });
  after(() => s.cleanup());

  test("explains that a key is needed", async () => {
    const ana = await s.addUser({ name: "Ana", handle: "ana2", role: "admin" });
    const agent = s.context.agents.create({ name: "Solo", ownerId: ana.id, runtime: "docker" });
    const dm = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "dm", members: [{ type: "agent", id: agent.id }] } });
    await s.api("POST", `/api/channels/${dm.body.id}/messages`, { cookie: ana.cookie, body: { text: "hello" } });
    await s.settle();
    const msg = s.context.db.get<{ text: string; status: string }>("SELECT * FROM messages WHERE author_type = 'agent' ORDER BY id DESC LIMIT 1")!;
    assert.equal(msg.status, "error");
    assert.match(msg.text, /no Anthropic API key/);
    assert.equal(s.query.calls.length, 0);
    assert.equal(s.runtimes.launches.length, 0);
  });
});

describe("external runs", () => {
  let s: AgentTestServer;
  before(async () => {
    s = await startAgentServer({ mode: "enterprise" });
  });
  after(() => s.cleanup());

  test("run through the same path, keyed by conversation", async () => {
    const owner = await s.addUser({ name: "Owner", handle: "own", role: "admin" });
    const agent = s.context.agents.create({ name: "Bridge", ownerId: owner.id, runtime: "docker" });
    s.query.push(reply("Hi from Discord", { sessionId: "ext-1" }), reply("Again", { sessionId: "ext-1" }));
    const deltas: string[] = [];
    const res = await s.context.runner.runExternal({
      agentId: agent.id,
      conversationKey: "discord:g:c:t",
      author: { platform: "Discord", id: "u1", name: "Sam" },
      prompt: "Sam: hello",
      formatting: "Discord markdown",
      onDelta: (d) => deltas.push(d),
    });
    assert.equal(res.text, "Hi from Discord");
    assert.equal(deltas.join(""), "Hi from Discord");
    const call = s.query.calls[0]!;
    assert.equal(call.prompt, "Sam: hello");
    assert.match((call.options.systemPrompt as { append: string }).append, /Discord markdown/);
    assert.equal(s.runtimes.launches[0]!.userId, null);

    await s.context.runner.runExternal({
      agentId: agent.id,
      conversationKey: "discord:g:c:t",
      author: { platform: "Discord", id: "u1", name: "Sam" },
      prompt: "Sam: again",
      formatting: "Discord markdown",
    });
    assert.equal(s.query.calls[1]!.options.resume, "ext-1");
    assert.equal(s.context.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_runs WHERE channel_id = 'discord:g:c:t' AND status = 'complete'")!.n, 2);
    assert.equal(s.context.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM messages")!.n, 0, "nothing is posted to the workspace");
  });
});
