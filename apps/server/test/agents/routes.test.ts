import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Agent, McpServer } from "@openbot/shared";
import { startAgentServer, type AgentTestServer } from "./fakes.js";

type Person = { id: string; cookie: string; handle: string };

describe("agent routes (enterprise)", () => {
  let s: AgentTestServer;
  let admin: Person;
  let ana: Person;
  let bo: Person;
  before(async () => {
    s = await startAgentServer({ mode: "enterprise" });
    admin = await s.addUser({ name: "Root", role: "admin", handle: "root" });
    ana = await s.addUser({ name: "Ana", handle: "ana" });
    bo = await s.addUser({ name: "Bo", handle: "bo" });
  });
  after(() => s.cleanup());

  test("admins create workspace agents; members create private ones", async () => {
    const shared = await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "Research Bot", title: "Researcher" } });
    assert.equal(shared.status, 201);
    const a = shared.body as Agent;
    assert.equal(a.handle, "research-bot");
    assert.equal(a.visibility, "workspace");
    assert.equal(a.runtime, "docker");
    assert.equal(a.model, "claude-opus-5-5");
    assert.deepEqual(a.capabilities, { desktop: true, web: true, shell: true, phone: false });

    const mine = await s.api("POST", "/api/agents", { cookie: ana.cookie, body: { name: "Ana's helper", visibility: "workspace" } });
    assert.equal(mine.status, 201);
    assert.equal(mine.body.visibility, "private");

    const boList = await s.api("GET", "/api/agents", { cookie: bo.cookie });
    assert.deepEqual(
      (boList.body as Agent[]).map((x) => x.name),
      ["Research Bot"],
    );
    assert.equal((await s.api("GET", `/api/agents/${mine.body.id}`, { cookie: bo.cookie })).status, 404);
    assert.equal((await s.api("GET", `/api/agents/${mine.body.id}`, { cookie: ana.cookie })).status, 200);
    assert.equal((await s.api("GET", "/api/agents", { cookie: undefined })).status, 401);
  });

  test("input is validated", async () => {
    assert.equal((await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "" } })).status, 400);
    assert.equal((await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "X", bogus: 1 } })).status, 400);
    assert.equal((await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "X", effort: "huge" } })).status, 400);
    assert.equal((await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "X", handle: "root" } })).status, 409);
  });

  test("full access and local runtimes are refused in enterprise mode", async () => {
    const full = await s.api("POST", "/api/agents", {
      cookie: admin.cookie,
      body: { name: "Danger", runtime: "local", capabilities: { fullAccess: true } },
    });
    assert.ok(full.status === 400 || full.status === 403);
    const fullDocker = await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "Danger", capabilities: { fullAccess: true } } });
    assert.equal(fullDocker.status, 403);
    assert.equal(fullDocker.body.error.code, "full_access_not_allowed");
    const local = await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "Local", runtime: "local" } });
    assert.equal(local.status, 400);
  });

  test("only owners and admins manage an agent", async () => {
    const a = (await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "Writer" } })).body as Agent;
    assert.equal((await s.api("PATCH", `/api/agents/${a.id}`, { cookie: ana.cookie, body: { title: "Hacked" } })).status, 403);
    const ok = await s.api("PATCH", `/api/agents/${a.id}`, { cookie: admin.cookie, body: { title: "Copywriter", effort: "high", instructions: "Be brief." } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.title, "Copywriter");
    assert.equal(ok.body.effort, "high");

    const own = (await s.api("POST", "/api/agents", { cookie: ana.cookie, body: { name: "Notes" } })).body as Agent;
    const share = await s.api("PATCH", `/api/agents/${own.id}`, { cookie: ana.cookie, body: { visibility: "workspace" } });
    assert.equal(share.status, 403);
    assert.equal((await s.api("PATCH", `/api/agents/${own.id}`, { cookie: ana.cookie, body: { name: "My notes" } })).body.name, "My notes");
    // Admins don't see members' private agents.
    assert.equal((await s.api("PATCH", `/api/agents/${own.id}`, { cookie: admin.cookie, body: { name: "x" } })).status, 404);
  });

  test("deleting stops the agent, removes its environment and frees the handle", async () => {
    const a = (await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "Temp", handle: "temp" } })).body as Agent;
    const ch = await s.api("POST", "/api/channels", {
      cookie: admin.cookie,
      body: { kind: "channel", name: "temp-room", members: [{ type: "agent", id: a.id }] },
    });
    assert.equal((await s.api("DELETE", `/api/agents/${a.id}`, { cookie: ana.cookie })).status, 403);
    const del = await s.api("DELETE", `/api/agents/${a.id}`, { cookie: admin.cookie });
    assert.deepEqual(del.body, { ok: true });
    assert.deepEqual(s.runtimes.destroyed, [a.id]);
    assert.equal((await s.api("GET", `/api/agents/${a.id}`, { cookie: admin.cookie })).status, 404);
    const channel = await s.api("GET", `/api/channels/${ch.body.id}`, { cookie: admin.cookie });
    assert.ok(!channel.body.members.some((m: { id: string }) => m.id === a.id));
    assert.equal((await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "Temp", handle: "temp" } })).status, 201);
  });

  test("deleting an agent while a follow-up is queued doesn't start it again", async () => {
    const a = (await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "Racer", handle: "racer" } })).body as Agent;
    const dm = await s.api("POST", "/api/channels", { cookie: admin.cookie, body: { kind: "dm", members: [{ type: "agent", id: a.id }] } });
    // The first run works until it is aborted; a second message queues a follow-up.
    s.query.push(async function* (call) {
      yield { type: "system", subtype: "init", session_id: "old-session" } as never;
      await new Promise<void>((resolve) => call.options.abortController!.signal.addEventListener("abort", () => resolve()));
      throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
    });
    const launchesBefore = s.runtimes.launches.length;
    await s.api("POST", `/api/channels/${dm.body.id}/messages`, { cookie: admin.cookie, body: { text: "start" } });
    for (let i = 0; i < 50 && s.runtimes.launches.length === launchesBefore; i++) await new Promise((r) => setTimeout(r, 10));
    await s.api("POST", `/api/channels/${dm.body.id}/messages`, { cookie: admin.cookie, body: { text: "and then" } });

    // Removing the environment takes a while; nothing may launch meanwhile or after.
    const destroy = s.runtimes.destroy.bind(s.runtimes);
    s.runtimes.destroy = async (id) => {
      await new Promise((r) => setTimeout(r, 50));
      return destroy(id);
    };
    try {
      assert.deepEqual((await s.api("DELETE", `/api/agents/${a.id}`, { cookie: admin.cookie })).body, { ok: true });
      await s.settle();
    } finally {
      s.runtimes.destroy = destroy;
    }
    assert.equal(s.runtimes.launches.length, launchesBefore + 1, "the queued follow-up never launched");
    assert.equal(s.context.db.get("SELECT 1 AS x FROM agent_conversations WHERE agent_id = ?", a.id), undefined);
  });

  test("a reset waits for a launch in progress and drops the old session", async () => {
    const a = (await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "Resetter", handle: "resetter" } })).body as Agent;
    const dm = await s.api("POST", "/api/channels", { cookie: admin.cookie, body: { kind: "dm", members: [{ type: "agent", id: a.id }] } });
    s.query.push(async function* (call) {
      yield { type: "system", subtype: "init", session_id: "stale-session" } as never;
      await new Promise<void>((resolve) => call.options.abortController!.signal.addEventListener("abort", () => resolve()));
      throw Object.assign(new Error("Operation aborted"), { name: "AbortError" });
    });
    const launchesBefore = s.runtimes.launches.length;
    await s.api("POST", `/api/channels/${dm.body.id}/messages`, { cookie: admin.cookie, body: { text: "work" } });
    for (let i = 0; i < 50 && s.runtimes.launches.length === launchesBefore; i++) await new Promise((r) => setTimeout(r, 10));
    const reset = await s.api("POST", `/api/agents/${a.id}/runtime/reset`, { cookie: admin.cookie });
    assert.equal(reset.status, 200);
    await s.settle();
    assert.equal(s.services.runner.getSession(a.id, dm.body.id, null), null, "the aborted run didn't store its session after the reset");
  });

  test("runtime control calls the runtime manager", async () => {
    const a = (await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "Ops" } })).body as Agent;
    const info = await s.api("GET", `/api/agents/${a.id}/runtime`, { cookie: bo.cookie });
    assert.equal(info.status, 200);
    assert.equal(info.body.kind, "docker");
    assert.equal((await s.api("POST", `/api/agents/${a.id}/runtime/start`, { cookie: bo.cookie })).status, 403);
    const started = await s.api("POST", `/api/agents/${a.id}/runtime/start`, { cookie: admin.cookie });
    assert.equal(started.body.state, "running");
    assert.ok(s.events.some((e) => e.type === "agent.status" && e.agentId === a.id && e.runtime?.state === "running"));

    s.context.db.run(
      "INSERT INTO channels (id, kind, created_by, created_at) VALUES ('C1', 'channel', ?, '2026-01-01T00:00:00.000Z')",
      admin.id,
    );
    s.context.db.run(
      "INSERT INTO agent_conversations (agent_id, channel_id, thread_root_id, claude_session_id, updated_at) VALUES (?, 'C1', '', 'sess', 'x')",
      a.id,
    );
    const reset = await s.api("POST", `/api/agents/${a.id}/runtime/reset`, { cookie: admin.cookie });
    assert.equal(reset.body.state, "missing");
    assert.equal(s.services.runner.getSession(a.id, "C1", null), null);
    assert.equal((await s.api("POST", `/api/agents/${a.id}/runtime/explode`, { cookie: admin.cookie })).status, 400);
  });

  test("MCP connections keep secrets write-only", async () => {
    const a = (await s.api("POST", "/api/agents", { cookie: admin.cookie, body: { name: "Coder" } })).body as Agent;
    const created = await s.api("POST", `/api/agents/${a.id}/mcp`, {
      cookie: admin.cookie,
      body: { name: "github", transport: "stdio", command: "npx", args: ["-y", "github-mcp"], env: { GITHUB_TOKEN: "ghp_secret123" } },
    });
    assert.equal(created.status, 201);
    const server = created.body as McpServer;
    assert.deepEqual(server.envKeys, ["GITHUB_TOKEN"]);
    assert.ok(!JSON.stringify(created.body).includes("ghp_secret123"));
    const raw = s.context.db.get<{ config: string }>("SELECT config FROM agent_mcp_servers WHERE id = ?", server.id)!;
    assert.ok(!raw.config.includes("ghp_secret123"), "stored encrypted");
    assert.deepEqual(s.services.mcp.sdkConfigs(a.id).github, {
      type: "stdio",
      command: "npx",
      args: ["-y", "github-mcp"],
      env: { GITHUB_TOKEN: "ghp_secret123" },
    });

    const listed = await s.api("GET", `/api/agents/${a.id}/mcp`, { cookie: admin.cookie });
    assert.equal(listed.body.length, 1);
    assert.equal((await s.api("GET", `/api/agents/${a.id}/mcp`, { cookie: ana.cookie })).status, 403);

    const patched = await s.api("PATCH", `/api/agents/${a.id}/mcp/${server.id}`, {
      cookie: admin.cookie,
      body: { env: { GITHUB_TOKEN: "", OTHER: "1" }, enabled: false },
    });
    assert.deepEqual(patched.body.envKeys, ["OTHER"]);
    assert.equal(patched.body.enabled, false);
    assert.deepEqual(s.services.mcp.sdkConfigs(a.id), {});

    const http = await s.api("POST", `/api/agents/${a.id}/mcp`, {
      cookie: admin.cookie,
      body: { name: "docs", transport: "http", url: "https://mcp.example.com/mcp", headers: { Authorization: "Bearer abc" } },
    });
    assert.deepEqual(http.body.headerKeys, ["Authorization"]);
    assert.equal((await s.api("POST", `/api/agents/${a.id}/mcp`, { cookie: admin.cookie, body: { name: "x", transport: "http" } })).status, 400);
    assert.equal(
      (await s.api("POST", `/api/agents/${a.id}/mcp`, { cookie: admin.cookie, body: { name: "openbot", transport: "stdio", command: "x" } })).status,
      409,
    );
    assert.equal(
      (await s.api("POST", `/api/agents/${a.id}/mcp`, { cookie: admin.cookie, body: { name: "bad", transport: "http", url: "file:///etc/passwd" } })).status,
      400,
    );
    assert.deepEqual((await s.api("DELETE", `/api/agents/${a.id}/mcp/${http.body.id}`, { cookie: admin.cookie })).body, { ok: true });
    assert.equal((await s.api("DELETE", `/api/agents/${a.id}/mcp/${http.body.id}`, { cookie: admin.cookie })).status, 404);
  });
});

describe("agent routes (individual)", () => {
  let s: AgentTestServer;
  let owner: { id: string; cookie: string };
  before(async () => {
    s = await startAgentServer({ mode: "individual" });
    const row = s.context.users.list()[0]!;
    owner = { id: row.id, cookie: s.context.sessions.create(row.id) };
  });
  after(() => s.cleanup());

  test("full access is allowed for local agents", async () => {
    const res = await s.api("POST", "/api/agents", {
      cookie: owner.cookie,
      body: { name: "Hands", runtime: "local", capabilities: { fullAccess: true, sudo: true, desktop: true } },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.capabilities.fullAccess, true);
    assert.equal(res.body.capabilities.desktop, false, "no desktop outside Docker");
    assert.equal(res.body.visibility, "private");
    const sudoOnly = await s.api("POST", "/api/agents", { cookie: owner.cookie, body: { name: "Sudo", runtime: "local", capabilities: { sudo: true } } });
    assert.equal(sudoOnly.status, 400);
  });
});
