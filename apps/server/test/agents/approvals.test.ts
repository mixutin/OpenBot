import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Agent, Approval } from "@openbot/shared";
import { startAgentServer, type AgentTestServer } from "./fakes.js";

type Person = { id: string; cookie: string; handle: string };

describe("approvals", () => {
  let s: AgentTestServer;
  let ana: Person;
  let bo: Person;
  let agent: Agent;
  let dmId: string;
  before(async () => {
    s = await startAgentServer({ mode: "enterprise" });
    ana = await s.addUser({ name: "Ana", handle: "ana" });
    bo = await s.addUser({ name: "Bo", handle: "bo" });
    agent = s.context.agents.create({ name: "Ops", ownerId: ana.id, runtime: "docker" });
    dmId = (await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "dm", members: [{ type: "agent", id: agent.id }] } })).body.id;
  });
  after(() => s.cleanup());

  const lastRequested = (): Approval => {
    const ev = s.events.filter((e) => e.type === "approval.requested").at(-1);
    assert.ok(ev && ev.type === "approval.requested");
    return ev.approval;
  };

  test("a person approves; others can't decide", async () => {
    const pending = s.context.approvals.request({
      agentId: agent.id,
      userId: ana.id,
      kind: "sudo",
      title: "Run sudo apt-get install ffmpeg",
      detail: "apt-get install -y ffmpeg",
    });
    const approval = lastRequested();
    assert.equal(approval.summary, "Run sudo apt-get install ffmpeg");
    assert.equal(approval.input, "apt-get install -y ffmpeg");
    assert.equal(approval.channelId, dmId, "falls back to the person's DM with the agent");
    const card = s.context.db.get<{ metadata: string }>("SELECT metadata FROM messages WHERE channel_id = ? ORDER BY id DESC LIMIT 1", dmId)!;
    assert.equal(JSON.parse(card.metadata).approvalId, approval.id);

    const list = await s.api("GET", "/api/approvals", { cookie: ana.cookie });
    assert.deepEqual(
      (list.body as Approval[]).map((a) => a.id),
      [approval.id],
    );
    assert.deepEqual((await s.api("GET", "/api/approvals", { cookie: bo.cookie })).body, []);

    assert.equal((await s.api("POST", `/api/approvals/${approval.id}`, { cookie: bo.cookie, body: { decision: "allow" } })).status, 403);
    assert.equal((await s.api("POST", `/api/approvals/${approval.id}`, { cookie: ana.cookie, body: { decision: "maybe" } })).status, 400);
    const decided = await s.api("POST", `/api/approvals/${approval.id}`, { cookie: ana.cookie, body: { decision: "allow" } });
    assert.equal(decided.status, 200);
    assert.equal(decided.body.status, "allowed");
    assert.equal(decided.body.decidedBy, ana.id);
    assert.equal(await pending, "approved");
    assert.ok(s.events.some((e) => e.type === "approval.resolved" && e.approval.id === approval.id));
    assert.equal((await s.api("POST", `/api/approvals/${approval.id}`, { cookie: ana.cookie, body: { decision: "deny" } })).status, 409);
  });

  test("deny with { approve: false }", async () => {
    const pending = s.context.approvals.request({ agentId: agent.id, userId: ana.id, channelId: dmId, kind: "agent", title: "Delete the old branch" });
    const approval = lastRequested();
    await s.api("POST", `/api/approvals/${approval.id}`, { cookie: ana.cookie, body: { approve: false } });
    assert.equal(await pending, "denied");
  });

  test("requests expire on timeout or abort", async () => {
    assert.equal(await s.context.approvals.request({ agentId: agent.id, userId: ana.id, kind: "agent", title: "Wait", timeoutMs: 20 }), "expired");
    assert.equal(s.context.approvals.get(lastRequested().id)!.status, "expired");

    const controller = new AbortController();
    const pending = s.context.approvals.request({ agentId: agent.id, userId: ana.id, kind: "agent", title: "Abort me", signal: controller.signal });
    controller.abort();
    assert.equal(await pending, "expired");
  });

  test("without a named person, the owner or channel members decide", async () => {
    const pending = s.context.approvals.request({ agentId: agent.id, channelId: dmId, kind: "agent", title: "Owner decides" });
    const approval = lastRequested();
    assert.equal((await s.api("POST", `/api/approvals/${approval.id}`, { cookie: bo.cookie, body: { decision: "allow" } })).status, 403);
    await s.api("POST", `/api/approvals/${approval.id}`, { cookie: ana.cookie, body: { decision: "allow" } });
    assert.equal(await pending, "approved");
  });

  test("runtime requests find the run's conversation by runId", async () => {
    s.context.approvals.setRunLocator((runId) => (runId === "R1" ? { channelId: dmId, threadRootId: null, userId: ana.id } : undefined));
    const pending = s.context.approvals.request({ agentId: agent.id, runId: "R1", kind: "sudo", title: "sudo ls", timeoutMs: 1000 });
    const approval = lastRequested();
    assert.equal(approval.channelId, dmId);
    s.context.approvals.decide(approval.id, { id: ana.id, role: "member" }, true);
    assert.equal(await pending, "approved");
  });
});
