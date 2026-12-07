import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Message } from "@openbot/shared";
import type { BusEvents } from "../src/lib/bus.js";
import { startTestServer, type TestServer } from "./helpers.js";

describe("messages", () => {
  let s: TestServer;
  let ana: { id: string; cookie: string; handle: string };
  let bo: { id: string; cookie: string; handle: string };
  let admin: { id: string; cookie: string; handle: string };
  let agentId: string;
  let channelId: string;
  before(async () => {
    s = await startTestServer({ mode: "enterprise" });
    ana = await s.addUser({ name: "Ana", handle: "ana" });
    bo = await s.addUser({ name: "Bo", handle: "bo" });
    admin = await s.addUser({ name: "Root", role: "admin" });
    agentId = s.context.agents.create({ name: "Research Bot", ownerId: ana.id }).id;
    const c = await s.api("POST", "/api/channels", {
      cookie: ana.cookie,
      body: { kind: "channel", name: "general-talk", members: [{ type: "user", id: bo.id }, { type: "user", id: admin.id }, { type: "agent", id: agentId }] },
    });
    channelId = c.body.id;
  });
  after(() => s.cleanup());

  const post = (cookie: string, text: string, threadRootId?: string) =>
    s.api("POST", `/api/channels/${channelId}/messages`, { cookie, body: { text, threadRootId } });

  test("posting fires the bus event with the channel", async () => {
    const events: BusEvents["message.created"][0][] = [];
    const listener = (e: BusEvents["message.created"][0]) => events.push(e);
    s.context.bus.on("message.created", listener);
    const res = await post(ana.cookie, "Hello team");
    s.context.bus.off("message.created", listener);
    assert.equal(res.status, 201);
    assert.equal(res.body.text, "Hello team");
    assert.deepEqual(res.body.author, { type: "user", id: ana.id });
    assert.equal(res.body.status, "complete");
    assert.equal(res.body.replyCount, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0]!.message.id, res.body.id);
    assert.equal(events[0]!.channel.id, channelId);
    assert.ok(events[0]!.channel.members.some((m) => m.type === "agent" && m.id === agentId));

    const empty = await post(ana.cookie, "   ");
    assert.equal(empty.status, 400);
  });

  test("mentions resolve to people and agents", async () => {
    const res = await post(bo.cookie, "@ana can you ask @research-bot? cc @nobody and email x@ana.com");
    assert.deepEqual(res.body.metadata.mentions, [
      { type: "user", id: ana.id },
      { type: "agent", id: agentId },
    ]);
  });

  test("history paginates newest last", async () => {
    const c = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "channel", name: "paging" } });
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      const r = await s.api("POST", `/api/channels/${c.body.id}/messages`, { cookie: ana.cookie, body: { text: `m${i}` } });
      ids.push(r.body.id);
    }
    const page1 = await s.api("GET", `/api/channels/${c.body.id}/messages?limit=3`, { cookie: ana.cookie });
    assert.deepEqual(page1.body.map((m: Message) => m.text), ["m4", "m5", "m6"]);
    const page2 = await s.api("GET", `/api/channels/${c.body.id}/messages?limit=3&before=${page1.body[0].id}`, { cookie: ana.cookie });
    assert.deepEqual(page2.body.map((m: Message) => m.text), ["m1", "m2", "m3"]);
    const page3 = await s.api("GET", `/api/channels/${c.body.id}/messages?limit=3&before=${page2.body[0].id}`, { cookie: ana.cookie });
    assert.deepEqual(page3.body.map((m: Message) => m.text), ["m0"]);
    const bad = await s.api("GET", `/api/channels/${c.body.id}/messages?limit=1000`, { cookie: ana.cookie });
    assert.equal(bad.status, 400);
  });

  test("threads: replies stay out of the channel and update the root", async () => {
    const root = await post(ana.cookie, "Thread root");
    const r1 = await post(bo.cookie, "reply one", root.body.id);
    const r2 = await post(ana.cookie, "reply two", root.body.id);
    assert.equal(r1.body.threadRootId, root.body.id);
    assert.equal(r1.body.replyCount, undefined);

    const replyToReply = await post(ana.cookie, "nested", r1.body.id);
    assert.equal(replyToReply.status, 400);

    const thread = await s.api("GET", `/api/channels/${channelId}/messages?thread=${root.body.id}`, { cookie: bo.cookie });
    assert.deepEqual(thread.body.map((m: Message) => m.id), [r1.body.id, r2.body.id]);

    const top = await s.api("GET", `/api/channels/${channelId}/messages`, { cookie: bo.cookie });
    assert.ok(!top.body.some((m: Message) => m.threadRootId));
    const rootNow = top.body.find((m: Message) => m.id === root.body.id);
    assert.equal(rootNow.replyCount, 2);
    assert.equal(rootNow.lastReplyAt, r2.body.createdAt);

    // A deleted root with replies stays as a placeholder.
    await s.api("DELETE", `/api/messages/${root.body.id}`, { cookie: ana.cookie });
    const after = await s.api("GET", `/api/channels/${channelId}/messages`, { cookie: bo.cookie });
    const placeholder = after.body.find((m: Message) => m.id === root.body.id);
    assert.equal(placeholder.deleted, true);
    assert.equal(placeholder.text, "");
  });

  test("edit and delete permissions", async () => {
    const m = await post(ana.cookie, "Original @bo");
    const notMine = await s.api("PATCH", `/api/messages/${m.body.id}`, { cookie: bo.cookie, body: { text: "hacked" } });
    assert.equal(notMine.status, 403);
    const edited = await s.api("PATCH", `/api/messages/${m.body.id}`, { cookie: ana.cookie, body: { text: "Edited, no mentions" } });
    assert.equal(edited.body.text, "Edited, no mentions");
    assert.ok(edited.body.editedAt);
    assert.equal(edited.body.metadata.mentions, undefined);

    const del = await s.api("DELETE", `/api/messages/${m.body.id}`, { cookie: bo.cookie });
    assert.equal(del.status, 403);
    assert.equal((await s.api("DELETE", `/api/messages/${m.body.id}`, { cookie: ana.cookie })).status, 200);
    const gone = await s.api("GET", `/api/channels/${channelId}/messages`, { cookie: ana.cookie });
    assert.ok(!gone.body.some((x: Message) => x.id === m.body.id));

    const bos = await post(bo.cookie, "Admins can delete this");
    assert.equal((await s.api("DELETE", `/api/messages/${bos.body.id}`, { cookie: admin.cookie })).status, 200);

    const agentMsg = s.context.messages.createAgentMessage(channelId, agentId, null, "complete", "Agent says hi");
    assert.equal((await s.api("PATCH", `/api/messages/${agentMsg.id}`, { cookie: ana.cookie, body: { text: "x" } })).status, 403);
    // Ana owns the agent, so she may delete its message; Bo may not.
    assert.equal((await s.api("DELETE", `/api/messages/${agentMsg.id}`, { cookie: bo.cookie })).status, 403);
    assert.equal((await s.api("DELETE", `/api/messages/${agentMsg.id}`, { cookie: ana.cookie })).status, 200);
  });

  test("unread and mention counts follow the read marker", async () => {
    const c = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "channel", name: "unread-test", members: [{ type: "user", id: bo.id }] } });
    const id = c.body.id;
    const channelFor = async (cookie: string) =>
      (await s.api("GET", "/api/channels", { cookie })).body.find((x: { id: string }) => x.id === id);

    await s.api("POST", `/api/channels/${id}/messages`, { cookie: ana.cookie, body: { text: "one" } });
    await s.api("POST", `/api/channels/${id}/messages`, { cookie: ana.cookie, body: { text: "two @bo" } });
    const last = await s.api("POST", `/api/channels/${id}/messages`, { cookie: ana.cookie, body: { text: "three" } });

    const bos = await channelFor(bo.cookie);
    assert.equal(bos.unreadCount, 3);
    assert.equal(bos.mentionCount, 1);
    assert.ok(bos.lastMessageAt);
    const anas = await channelFor(ana.cookie);
    assert.equal(anas.unreadCount, 0, "own messages are read");

    const read = await s.api("POST", `/api/channels/${id}/read`, { cookie: bo.cookie, body: { messageId: last.body.id } });
    assert.equal(read.body.unreadCount, 0);
    assert.equal(read.body.mentionCount, 0);
    assert.equal(read.body.lastReadId, last.body.id);

    // The marker never moves backwards.
    const first = (await s.api("GET", `/api/channels/${id}/messages`, { cookie: bo.cookie })).body[0];
    const back = await s.api("POST", `/api/channels/${id}/read`, { cookie: bo.cookie, body: { messageId: first.id } });
    assert.equal(back.body.lastReadId, last.body.id);

    // An agent reply counts as unread for both.
    s.context.messages.createAgentMessage(id, agentId, null, "complete", "From the agent");
    assert.equal((await channelFor(bo.cookie)).unreadCount, 1);
    assert.equal((await channelFor(ana.cookie)).unreadCount, 1);
  });

  test("orchestrator helpers: placeholder, update and stop", async () => {
    const placeholder = s.context.messages.createAgentMessage(channelId, agentId, null);
    assert.equal(placeholder.status, "streaming");
    assert.deepEqual(placeholder.author, { type: "agent", id: agentId });
    const done = s.context.messages.updateMessage(placeholder.id, { text: "Done, @ana", status: "complete", metadata: { costUsd: 0.01 } });
    assert.equal(done.status, "complete");
    assert.equal(done.metadata.costUsd, 0.01);
    assert.deepEqual(done.metadata.mentions, [{ type: "user", id: ana.id }]);

    const streaming = s.context.messages.createAgentMessage(channelId, agentId, null);
    const stopped = await s.api("POST", `/api/messages/${streaming.id}/stop`, { cookie: bo.cookie });
    assert.equal(stopped.body.status, "stopped", "with no orchestrator listening, stop marks it directly");

    const another = s.context.messages.createAgentMessage(channelId, agentId, null);
    let asked = "";
    s.context.bus.once("message.stop", (e) => (asked = e.message.id));
    await s.api("POST", `/api/messages/${another.id}/stop`, { cookie: bo.cookie });
    assert.equal(asked, another.id);
  });
});
