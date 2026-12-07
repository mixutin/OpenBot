import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Agent, AgentCapabilities, PhoneCall } from "@openbot/shared";
import type { PhoneService, PlaceCallRequest } from "../../src/agents/contracts.js";
import { describeToolUse } from "../../src/agents/activity.js";
import { buildSystemPrompt } from "../../src/agents/prompt.js";
import { buildOpenbotTools, type ToolContext } from "../../src/agents/tools.js";
import { startAgentServer, type AgentTestServer } from "./fakes.js";

type Person = { id: string; cookie: string; handle: string };

const text = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text ?? "").join("");

describe("openbot tools", () => {
  let s: AgentTestServer;
  let ana: Person;
  let bo: Person;
  let agent: Agent;
  let channelId: string;
  const calls: PlaceCallRequest[] = [];

  before(async () => {
    s = await startAgentServer({ mode: "enterprise" });
    ana = await s.addUser({ name: "Ana", handle: "ana", role: "admin" });
    bo = await s.addUser({ name: "Bo", handle: "bo" });
    s.context.users.update(bo.id, { phone: "+358401234567" });
    agent = s.context.agents.create({ name: "Caller", handle: "caller", ownerId: ana.id, runtime: "docker", capabilities: { phone: true } });
    channelId = (
      await s.api("POST", "/api/channels", {
        cookie: ana.cookie,
        body: { kind: "channel", name: "ops", members: [{ type: "user", id: bo.id }, { type: "agent", id: agent.id }] },
      })
    ).body.id;
    for (let i = 1; i <= 3; i++) await s.api("POST", `/api/channels/${channelId}/messages`, { cookie: ana.cookie, body: { text: `note ${i}` } });
    const phone: PhoneService = {
      configured: () => true,
      placeCall: async (req) => {
        calls.push(req);
        return { id: "call1", status: "queued" } as PhoneCall;
      },
      listCalls: () => [],
    };
    s.context.phone = phone;
  });
  after(() => s.cleanup());

  const tools = (over: Partial<ToolContext> = {}) => {
    const tc: ToolContext = {
      ctx: s.context,
      agent,
      runId: "run1",
      userId: ana.id,
      channelId,
      threadRootId: null,
      approvals: s.context.approvals,
      reader: s.services.runner.reader,
      signal: new AbortController().signal,
      ...over,
    };
    return Object.fromEntries(buildOpenbotTools(tc).map((t) => [t.name, t]));
  };

  test("workspace runs get the chat tools; phone calls only safe ones; outside chats none", () => {
    assert.deepEqual(Object.keys(tools()).sort(), ["call_member", "list_members", "read_history", "request_approval", "send_message"]);
    assert.deepEqual(Object.keys(tools({ channelId: null })).sort(), ["call_member", "list_members"]);
    const noPhone = { ...agent, capabilities: { ...agent.capabilities, phone: false } as AgentCapabilities };
    assert.deepEqual(Object.keys(tools({ channelId: null, agent: noPhone })), ["list_members"]);
    // Strangers in a Discord/Telegram/Slack chat can't list the members or have them phoned.
    assert.deepEqual(Object.keys(tools({ channelId: null, userId: null, outsideChat: true })), []);
  });

  test("send_message posts to the conversation", async () => {
    const posted: string[] = [];
    const t = tools({ onPost: (m) => posted.push(m.text) });
    const res = await t.send_message!.handler({ text: "Halfway done, @bo" }, {});
    assert.equal(text(res), "Posted.");
    assert.deepEqual(posted, ["Halfway done, @bo"]);
    const last = s.context.db.get<{ author_id: string; text: string }>("SELECT * FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT 1", channelId)!;
    assert.equal(last.author_id, agent.id);
  });

  test("read_history pages backwards and list_members describes people and agents", async () => {
    const page = text(await tools().read_history!.handler({ limit: 2 }, {}));
    assert.match(page, /note 3/);
    assert.match(page, /before="/);
    const before = /before="([^"]+)"/.exec(page)![1];
    const older = text(await tools().read_history!.handler({ limit: 2, before }, {}));
    assert.match(older, /note 1|note 2/);
    assert.doesNotMatch(older, /Halfway/);

    const members = text(await tools().list_members!.handler({}, {}));
    assert.match(members, /Ana \(@ana\): person, admin/);
    assert.match(members, /Bo \(@bo\): person \(can be phoned\)/);
    assert.match(members, /Caller \(@caller\) \(you\): AI agent/);
    assert.doesNotMatch(members, /\+358/);
  });

  test("call_member needs the person's consent in enterprise mode unless they asked", async () => {
    const pending = tools().call_member!.handler({ handle: "@bo", reason: "The deploy failed" }, {});
    await new Promise((r) => setTimeout(r, 10));
    const req = s.events.filter((e) => e.type === "approval.requested").at(-1);
    assert.ok(req && req.type === "approval.requested");
    assert.match(req.approval.summary, /wants to phone you/);
    s.context.approvals.decide(req.approval.id, { id: bo.id, role: "member" }, true);
    assert.match(text(await pending), /Calling Bo/);
    assert.equal(calls.at(-1)!.userId, bo.id);
    assert.equal(calls.at(-1)!.channelId, channelId);

    const direct = await tools({ userId: bo.id }).call_member!.handler({ handle: "bo", reason: "You asked me to call" }, {});
    assert.match(text(direct), /Calling Bo/);
    assert.equal(calls.length, 2);

    const noPhone = await tools().call_member!.handler({ handle: "ana", reason: "x" }, {});
    assert.equal(noPhone.isError, true);
  });

  test("request_approval waits for the decision", async () => {
    const pending = tools().request_approval!.handler({ title: "Force-push main" }, {});
    await new Promise((r) => setTimeout(r, 10));
    const req = s.events.filter((e) => e.type === "approval.requested").at(-1)!;
    assert.ok(req.type === "approval.requested");
    s.context.approvals.decide(req.approval.id, { id: ana.id, role: "admin" }, false);
    assert.match(text(await pending), /Denied/);
  });
});

describe("personality and activity labels", () => {
  test("the system prompt carries the agent's identity and instructions", () => {
    const agent = {
      id: "A",
      name: "Mira",
      handle: "mira",
      title: "Data analyst",
      instructions: "Always cite your sources.",
      capabilities: { desktop: false, web: true, shell: true, phone: false },
    } as Agent;
    const prompt = buildSystemPrompt({
      agent,
      workspaceName: "Acme",
      mode: "enterprise",
      environment: "Ubuntu container, home /home/agent.",
      surface: { kind: "workspace" },
      tools: { sendMessage: true, history: true, call: false, approval: true },
    });
    assert.match(prompt, /You are Mira \(@mira\), Data analyst/);
    assert.match(prompt, /running on OpenBot/);
    assert.match(prompt, /"Acme" workspace/);
    assert.match(prompt, /Always cite your sources\./);
    assert.match(prompt, /Ubuntu container/);
    assert.match(prompt, /request_approval/);
    assert.doesNotMatch(prompt, /call_member/);
  });

  test("tool calls read like a work trail", () => {
    const cwd = "/home/agent/work";
    assert.equal(describeToolUse("Read", { file_path: "/home/agent/work/src/app.ts" }, cwd).label, "Reading src/app.ts");
    assert.equal(describeToolUse("Bash", { command: "npm test" }).label, "Running npm test");
    assert.equal(describeToolUse("WebSearch", { query: "vite 7" }).label, "Searching the web for “vite 7”");
    assert.equal(describeToolUse("WebFetch", { url: "https://example.com/docs" }).label, "Opening example.com/docs");
    assert.equal(describeToolUse("mcp__desktop__click", { x: 512, y: 300 }).label, "Clicking at 512, 300");
    assert.equal(describeToolUse("mcp__desktop__computer", { action: "left_click", coordinate: [5, 6] }).label, "Clicking at 5, 6");
    assert.equal(describeToolUse("mcp__desktop__screenshot", {}).kind, "desktop");
    assert.equal(describeToolUse("mcp__github__create_issue", {}).label, "Using create issue");
    assert.equal(describeToolUse("mcp__openbot__call_member", { handle: "bo" }).label, "Calling @bo");
  });
});
