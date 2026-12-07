import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startTestServer, type TestServer } from "./helpers.js";

describe("channels, DMs and group chats", () => {
  let s: TestServer;
  let ana: { id: string; cookie: string };
  let bo: { id: string; cookie: string };
  let cy: { id: string; cookie: string };
  let admin: { id: string; cookie: string };
  let agentId: string;
  let privateAgentId: string;
  before(async () => {
    s = await startTestServer({ mode: "enterprise" });
    ana = await s.addUser({ name: "Ana" });
    bo = await s.addUser({ name: "Bo" });
    cy = await s.addUser({ name: "Cy" });
    admin = await s.addUser({ name: "Admin", role: "admin" });
    agentId = s.context.agents.create({ name: "Researcher", ownerId: ana.id }).id;
    privateAgentId = s.context.agents.create({ name: "Secret Helper", ownerId: bo.id, visibility: "private" }).id;
  });
  after(() => s.cleanup());

  test("create a public channel with an agent member", async () => {
    const res = await s.api("POST", "/api/channels", {
      cookie: ana.cookie,
      body: { kind: "channel", name: "Team Updates", topic: "Weekly", members: [{ type: "agent", id: agentId }] },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.name, "team-updates");
    assert.equal(res.body.isPrivate, false);
    assert.equal(res.body.unreadCount, 0);
    assert.deepEqual(
      res.body.members.map((m: { type: string; id: string; role: string }) => [m.type, m.id, m.role]),
      [
        ["user", ana.id, "owner"],
        ["agent", agentId, "member"],
      ],
    );
    const dup = await s.api("POST", "/api/channels", { cookie: bo.cookie, body: { kind: "channel", name: "team-updates" } });
    assert.equal(dup.status, 409);

    // Public: Bo can see it in browse and read it without joining, and can join.
    const browse = await s.api("GET", "/api/channels/browse", { cookie: bo.cookie });
    assert.ok(browse.body.some((c: { id: string }) => c.id === res.body.id));
    const history = await s.api("GET", `/api/channels/${res.body.id}/messages`, { cookie: bo.cookie });
    assert.equal(history.status, 200);
    const post = await s.api("POST", `/api/channels/${res.body.id}/messages`, { cookie: bo.cookie, body: { text: "hi" } });
    assert.equal(post.status, 403);
    const join = await s.api("POST", `/api/channels/${res.body.id}/join`, { cookie: bo.cookie });
    assert.equal(join.status, 200);
    const mine = await s.api("GET", "/api/channels", { cookie: bo.cookie });
    assert.ok(mine.body.some((c: { id: string }) => c.id === res.body.id));
  });

  test("private channels are visible only to members, even to admins", async () => {
    const res = await s.api("POST", "/api/channels", {
      cookie: ana.cookie,
      body: { kind: "channel", name: "secret-plans", isPrivate: true, members: [{ type: "user", id: bo.id }] },
    });
    const id = res.body.id;
    for (const outsider of [cy, admin]) {
      const browse = await s.api("GET", "/api/channels/browse", { cookie: outsider.cookie });
      assert.ok(!browse.body.some((c: { id: string }) => c.id === id));
      assert.equal((await s.api("GET", `/api/channels/${id}`, { cookie: outsider.cookie })).status, 404);
      assert.equal((await s.api("GET", `/api/channels/${id}/messages`, { cookie: outsider.cookie })).status, 404);
      assert.equal((await s.api("POST", `/api/channels/${id}/join`, { cookie: outsider.cookie })).status, 404);
    }
    assert.equal((await s.api("GET", `/api/channels/${id}`, { cookie: bo.cookie })).status, 200);

    // A member adds Cy; Cy can now see it.
    const add = await s.api("POST", `/api/channels/${id}/members`, { cookie: bo.cookie, body: { members: [{ type: "user", id: cy.id }] } });
    assert.equal(add.status, 200);
    assert.equal((await s.api("GET", `/api/channels/${id}`, { cookie: cy.cookie })).status, 200);
    // Only the channel owner can remove others; anyone can leave.
    const kick = await s.api("DELETE", `/api/channels/${id}/members/user/${ana.id}`, { cookie: cy.cookie });
    assert.equal(kick.status, 403);
    assert.equal((await s.api("POST", `/api/channels/${id}/leave`, { cookie: cy.cookie })).status, 200);
    assert.equal((await s.api("GET", `/api/channels/${id}`, { cookie: cy.cookie })).status, 404);
  });

  test("DMs with a person or an agent are de-duplicated", async () => {
    const a = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "dm", members: [{ type: "user", id: bo.id }] } });
    assert.equal(a.status, 201);
    assert.equal(a.body.kind, "dm");
    assert.equal(a.body.name, null);
    const b = await s.api("POST", "/api/channels", { cookie: bo.cookie, body: { kind: "dm", members: [{ type: "user", id: ana.id }] } });
    assert.equal(b.status, 200);
    assert.equal(b.body.id, a.body.id);

    const withAgent = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "dm", members: [{ type: "agent", id: agentId }] } });
    assert.equal(withAgent.status, 201);
    const again = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "dm", members: [{ type: "agent", id: agentId }] } });
    assert.equal(again.body.id, withAgent.body.id);

    const tooMany = await s.api("POST", "/api/channels", {
      cookie: ana.cookie,
      body: { kind: "dm", members: [{ type: "user", id: bo.id }, { type: "user", id: cy.id }] },
    });
    assert.equal(tooMany.status, 400);
    // Cy isn't in Ana and Bo's DM.
    assert.equal((await s.api("GET", `/api/channels/${a.body.id}/messages`, { cookie: cy.cookie })).status, 404);
  });

  test("group chats mix people and agents and are de-duplicated", async () => {
    const members = [
      { type: "user", id: bo.id },
      { type: "agent", id: agentId },
    ];
    const g = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "group", members } });
    assert.equal(g.status, 201);
    assert.equal(g.body.kind, "group");
    assert.equal(g.body.isPrivate, true);
    assert.equal(g.body.members.length, 3);
    const same = await s.api("POST", "/api/channels", {
      cookie: bo.cookie,
      body: { kind: "group", members: [{ type: "agent", id: agentId }, { type: "user", id: ana.id }] },
    });
    assert.equal(same.body.id, g.body.id);

    const tooFew = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "group", members: [{ type: "user", id: bo.id }] } });
    assert.equal(tooFew.status, 400);
  });

  test("other people's private agents can't be added", async () => {
    const res = await s.api("POST", "/api/channels", {
      cookie: ana.cookie,
      body: { kind: "dm", members: [{ type: "agent", id: privateAgentId }] },
    });
    assert.equal(res.status, 400);
    const own = await s.api("POST", "/api/channels", { cookie: bo.cookie, body: { kind: "dm", members: [{ type: "agent", id: privateAgentId }] } });
    assert.equal(own.status, 201);
  });

  test("admins can manage public channels; members can't rename others' channels", async () => {
    const c = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "channel", name: "rename-me" } });
    await s.api("POST", `/api/channels/${c.body.id}/join`, { cookie: bo.cookie });
    const denied = await s.api("PATCH", `/api/channels/${c.body.id}`, { cookie: bo.cookie, body: { name: "mine" } });
    assert.equal(denied.status, 403);
    const topic = await s.api("PATCH", `/api/channels/${c.body.id}`, { cookie: bo.cookie, body: { topic: "New topic" } });
    assert.equal(topic.body.topic, "New topic");
    const renamed = await s.api("PATCH", `/api/channels/${c.body.id}`, { cookie: admin.cookie, body: { name: "renamed" } });
    assert.equal(renamed.body.name, "renamed");
    const archived = await s.api("PATCH", `/api/channels/${c.body.id}`, { cookie: ana.cookie, body: { archived: true } });
    assert.equal(archived.body.archived, true);
    const list = await s.api("GET", "/api/channels", { cookie: ana.cookie });
    assert.ok(!list.body.some((x: { id: string }) => x.id === c.body.id));
  });
});
