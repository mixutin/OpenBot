import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { ServerEvent } from "@openbot/shared";
import { createConnectorsExtension, register } from "../../src/connectors/index.js";
import type { ConnectorService } from "../../src/connectors/service.js";
import type { ServerExtension } from "../../src/index.js";
import { startTestServer, type TestServer } from "../helpers.js";
import { ALICE, BOB, DISCORD_TOKEN, fakeFactory, FakeRunner, incoming } from "./fakes.js";

const setRunner =
  (runner: FakeRunner): ServerExtension =>
  (ctx) => {
    ctx.runner = runner;
  };

describe("connector routes and manager", () => {
  let s: TestServer;
  let owner: { id: string; cookie: string };
  let admin: { id: string; cookie: string };
  let member: { id: string; cookie: string };
  let other: { id: string; cookie: string };
  let agentId: string;
  const runner = new FakeRunner();
  const fake = fakeFactory();
  const events: { userIds: string[]; event: ServerEvent }[] = [];
  let service: ConnectorService;

  before(async () => {
    s = await startTestServer({ mode: "enterprise", extensions: [setRunner(runner), createConnectorsExtension({ adapterFactory: fake.factory })] });
    owner = await s.addUser({ role: "owner" });
    admin = await s.addUser({ role: "admin" });
    member = await s.addUser();
    other = await s.addUser();
    agentId = s.context.agents.create({ name: "Helper", ownerId: member.id }).id;
    service = s.context.connectors as ConnectorService;
    const hub = s.context.hub;
    const original = hub.toUsers.bind(hub);
    hub.toUsers = (ids, event) => {
      events.push({ userIds: [...ids], event });
      original(ids, event);
    };
  });
  after(() => s.cleanup());

  const url = () => `/api/agents/${agentId}/connectors`;

  test("only the agent's owner or an admin may manage connectors", async () => {
    assert.equal((await s.api("GET", url(), { cookie: other.cookie })).status, 403);
    assert.equal((await s.api("POST", url(), { cookie: other.cookie, body: { platform: "discord" } })).status, 403);
    assert.equal((await s.api("GET", url())).status, 401);
    assert.equal((await s.api("GET", url(), { cookie: member.cookie })).status, 200);
    assert.equal((await s.api("GET", url(), { cookie: admin.cookie })).status, 200);
    assert.equal((await s.api("GET", url(), { cookie: owner.cookie })).status, 200);
    assert.equal((await s.api("GET", "/api/agents/NOPE/connectors", { cookie: owner.cookie })).status, 404);
  });

  test("private agents are invisible to everyone but their owner, admins included", async () => {
    const priv = s.context.agents.create({ name: "Secret", ownerId: member.id, visibility: "private" });
    const privUrl = `/api/agents/${priv.id}/connectors`;
    assert.equal((await s.api("GET", privUrl, { cookie: other.cookie })).status, 404);
    for (const who of [admin, owner]) {
      assert.equal((await s.api("GET", privUrl, { cookie: who.cookie })).status, 404);
      assert.equal((await s.api("POST", privUrl, { cookie: who.cookie, body: { platform: "discord", secrets: { token: DISCORD_TOKEN } } })).status, 404);
    }
    assert.equal(service.list(priv.id).length, 0);
    assert.equal((await s.api("GET", privUrl, { cookie: member.cookie })).status, 200);
  });

  let connectorId: string;

  test("create: token is write-only and encrypted, IDs are cleaned up, the bot starts", async () => {
    const res = await s.api("POST", url(), {
      cookie: member.cookie,
      body: {
        platform: "discord",
        secrets: { token: DISCORD_TOKEN },
        config: { allowedUserIds: [` ${ALICE} `, ALICE, BOB], model: "claude-sonnet-5-5" },
      },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    connectorId = res.body.id;
    assert.equal(res.body.platform, "discord");
    assert.equal(res.body.enabled, true);
    assert.equal(res.body.configured, true);
    assert.equal(res.body.status, "connecting");
    assert.deepEqual(res.body.config, { allowedUserIds: [ALICE, BOB], model: "claude-sonnet-5-5" });
    assert.ok(!JSON.stringify(res.body).includes(DISCORD_TOKEN));
    assert.equal(res.body.secrets, undefined);

    const raw = s.context.db.get<{ secrets: string }>("SELECT secrets FROM agent_connectors WHERE id = ?", connectorId)!.secrets;
    assert.ok(raw.startsWith("v1:"));
    assert.ok(!raw.includes(DISCORD_TOKEN));

    await service.settled(connectorId);
    const list = await s.api("GET", url(), { cookie: member.cookie });
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].status, "connected");
    assert.equal(list.body[0].detail, "Connected as FakeBot#0001.");
    assert.ok(!JSON.stringify(list.body).includes(DISCORD_TOKEN));

    const adapter = fake.adapters.at(-1)!;
    assert.equal(adapter.options.secrets.token, DISCORD_TOKEN);
    assert.equal(adapter.options.botName, "Helper");

    const updates = events.filter((e) => e.event.type === "connector.updated");
    assert.ok(updates.length >= 2);
    const last = updates.at(-1)!;
    assert.ok(last.userIds.includes(member.id) && last.userIds.includes(owner.id) && last.userIds.includes(admin.id));
    assert.ok(!last.userIds.includes(other.id));
    assert.ok(!JSON.stringify(updates).includes(DISCORD_TOKEN));
  });

  test("messages flow through the gate to the runner with the bot's model", async () => {
    const adapter = fake.adapters.at(-1)!;
    const allowed = incoming();
    await adapter.handler!(allowed);
    assert.equal(runner.calls.length, 1);
    assert.equal(runner.calls[0]!.agentId, agentId);
    assert.equal(runner.calls[0]!.model, "claude-sonnet-5-5");
    assert.deepEqual(allowed.log.sent, ["echo: Alice"]);

    const stranger = incoming({ author: { id: "999999999999999999", name: "Eve" } });
    await adapter.handler!(stranger);
    assert.equal(runner.calls.length, 1);
    assert.deepEqual(stranger.log.sent, []);
  });

  test("validation: bad IDs, models, tokens and platforms are 400s with readable messages", async () => {
    const bad = async (body: unknown) => {
      const res = await s.api("POST", url(), { cookie: member.cookie, body });
      assert.equal(res.status, 400, JSON.stringify(res.body));
      return res.body.error.message as string;
    };
    assert.match(await bad({ platform: "discord", config: { allowedUserIds: ["alice"] } }), /allowedUserIds: "alice" is not a Discord user ID/);
    assert.match(await bad({ platform: "slack", config: { allowedUserIds: ["123456789012345678"] } }), /Slack user ID/);
    assert.match(await bad({ platform: "discord", config: { model: "gpt-4" } }), /model/);
    assert.match(await bad({ platform: "discord", secrets: { token: "short" } }), /Discord bot token/);
    assert.match(await bad({ platform: "slack", secrets: { botToken: "xapp-123456789012" } }), /xoxb-/);
    assert.match(await bad({ platform: "discord", secrets: { botToken: DISCORD_TOKEN } }), /take token/);
    assert.match(await bad({ platform: "irc" }), /discord, telegram or slack/);
  });

  test("update restarts the bot with the new settings; secrets merge; platform is fixed", async () => {
    const before = fake.adapters.length;
    const res = await s.api("PATCH", `${url()}/${connectorId}`, {
      cookie: admin.cookie,
      body: { config: { allowedUserIds: "", model: null, requireMention: false } },
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.config, { requireMention: false });
    assert.equal(res.body.configured, true, "the token was kept");
    await service.settled(connectorId);
    assert.equal(fake.adapters.length, before + 1);
    assert.equal(fake.adapters[before - 1]!.stopped, 1, "the old bot was stopped");

    const adapter = fake.adapters.at(-1)!;
    await adapter.handler!(incoming({ author: { id: "999999999999999999", name: "Eve" }, mentionsBot: false }));
    assert.equal(runner.calls.at(-1)!.model, undefined);
    assert.equal(runner.calls.at(-1)!.author.name, "Eve");

    const changePlatform = await s.api("PATCH", `${url()}/${connectorId}`, { cookie: member.cookie, body: { platform: "slack" } });
    assert.equal(changePlatform.status, 400);
    assert.equal((await s.api("PATCH", `${url()}/NOPE`, { cookie: member.cookie, body: {} })).status, 404);
    assert.equal((await s.api("PATCH", `${url()}/${connectorId}`, { cookie: other.cookie, body: { enabled: false } })).status, 403);
  });

  test("disable stops it; a rejected token shows an error status with detail", async () => {
    const res = await s.api("PATCH", `${url()}/${connectorId}`, { cookie: member.cookie, body: { enabled: false } });
    assert.equal(res.body.status, "stopped");
    await service.settled(connectorId);
    assert.equal(fake.adapters.at(-1)!.stopped, 1);
    assert.equal(service.runningCount(), 0);

    const badToken = `bad${DISCORD_TOKEN.slice(3)}`;
    const res2 = await s.api("PATCH", `${url()}/${connectorId}`, { cookie: member.cookie, body: { enabled: true, secrets: { token: badToken } } });
    assert.equal(res2.status, 200);
    await service.settled(connectorId);
    const [c] = service.list(agentId);
    assert.equal(c!.status, "error");
    assert.equal(c!.detail, "Discord rejected the token");
  });

  test("without a token the connector stays stopped and says what's missing", async () => {
    const res = await s.api("POST", url(), { cookie: member.cookie, body: { platform: "slack", secrets: { botToken: "xoxb-1234567890-abc" } } });
    assert.equal(res.status, 201);
    assert.equal(res.body.configured, false);
    assert.equal(res.body.status, "stopped");
    assert.match(res.body.detail, /app-level token/);
    await s.api("DELETE", `${url()}/${res.body.id}`, { cookie: member.cookie });
  });

  test("delete stops and removes it; removeAll clears an agent's bots", async () => {
    const del = await s.api("DELETE", `${url()}/${connectorId}`, { cookie: member.cookie });
    assert.deepEqual(del.body, { ok: true });
    assert.equal(service.list(agentId).length, 0);
    assert.equal((await s.api("DELETE", `${url()}/${connectorId}`, { cookie: member.cookie })).status, 404);

    const created = await service.create(agentId, { platform: "telegram", secrets: { token: "123456789:AAEabcdefghijklmnopqrstuvwxyz0123456" } });
    await service.settled(created.id);
    assert.equal(service.runningCount(), 1);
    await service.removeAll(agentId);
    assert.equal(service.runningCount(), 0);
    assert.equal(service.list(agentId).length, 0);
    assert.equal(fake.adapters.at(-1)!.stopped, 1);
  });
});

describe("connectors at server start", () => {
  test("a fresh server starts no bots with the default extension", async () => {
    const s = await startTestServer({ extensions: [register] });
    try {
      assert.equal((s.context.connectors as ConnectorService).runningCount(), 0);
    } finally {
      await s.cleanup();
    }
  });

  test("enabled connectors start at server start and stop on close", async () => {
    const fake = fakeFactory();
    const ext = createConnectorsExtension({ adapterFactory: fake.factory });
    const s = await startTestServer({ extensions: [ext] });
    const owner = await s.addUser({ role: "owner" });
    const agent = s.context.agents.create({ name: "Bot", ownerId: owner.id });
    const svc = s.context.connectors as ConnectorService;
    const on = await svc.create(agent.id, { platform: "discord", secrets: { token: DISCORD_TOKEN } });
    await svc.create(agent.id, { platform: "discord", enabled: false, secrets: { token: DISCORD_TOKEN } });
    const deletedAgent = s.context.agents.create({ name: "Gone", ownerId: owner.id });
    await svc.create(deletedAgent.id, { platform: "discord", secrets: { token: DISCORD_TOKEN } });
    await svc.settled(on.id);
    s.context.agents.softDelete(deletedAgent.id);
    await s.close();
    assert.ok(fake.adapters.every((a) => a.stopped === a.started), "everything stopped on close");

    // Same data folder, new server: only the enabled bot of the live agent starts.
    const fake2 = fakeFactory();
    const s2 = await startTestServer({ extensions: [createConnectorsExtension({ adapterFactory: fake2.factory })], config: { dataDir: s.dataDir } });
    try {
      const svc2 = s2.context.connectors as ConnectorService;
      await svc2.settled(on.id);
      assert.equal(fake2.adapters.length, 1);
      assert.equal(fake2.adapters[0]!.options.secrets.token, DISCORD_TOKEN);
      assert.equal(svc2.list(agent.id).find((c) => c.id === on.id)!.status, "connected");
    } finally {
      await s2.cleanup();
    }
  });
});
