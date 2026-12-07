import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { ServerEvent } from "@openbot/shared";
import WebSocket from "ws";
import { SESSION_COOKIE } from "../src/auth/sessions.js";
import { startTestServer, type TestServer } from "./helpers.js";

/** Connect and collect events. Resolves once "hello" arrives. */
function connect(url: string, cookie?: string, origin?: string): Promise<{ ws: WebSocket; events: ServerEvent[] }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (cookie) headers.cookie = `${SESSION_COOKIE}=${cookie}`;
    if (origin) headers.origin = origin;
    const ws = new WebSocket(url.replace(/^http/, "ws") + "/api/ws", { headers });
    const events: ServerEvent[] = [];
    ws.on("message", (data) => {
      const event = JSON.parse(data.toString()) as ServerEvent;
      events.push(event);
      if (event.type === "hello") resolve({ ws, events });
    });
    ws.on("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.on("error", reject);
  });
}

const waitFor = async (check: () => boolean, ms = 2000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for event");
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe("realtime", () => {
  let s: TestServer;
  before(async () => {
    s = await startTestServer({ mode: "enterprise", listen: true });
  });
  after(() => s.cleanup());

  test("rejects connections without a session or from another origin", async () => {
    await assert.rejects(connect(s.url), /HTTP 401/);
    const { cookie } = await s.addUser();
    await assert.rejects(connect(s.url, cookie, "https://evil.example"), /HTTP 403/);
  });

  test("members receive message.created only for their channels; typing is relayed", async () => {
    const ana = await s.addUser({ name: "Ana" });
    const bo = await s.addUser({ name: "Bo" });
    const cy = await s.addUser({ name: "Cy" });
    const shared = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "channel", name: "shared", members: [{ type: "user", id: bo.id }] } });
    const anaOnly = await s.api("POST", "/api/channels", { cookie: ana.cookie, body: { kind: "channel", name: "ana-only", isPrivate: true } });

    const bob = await connect(s.url, bo.cookie, s.url);
    assert.equal((bob.events[0] as Extract<ServerEvent, { type: "hello" }>).user.id, bo.id);
    const cyc = await connect(s.url, cy.cookie);

    await s.api("POST", `/api/channels/${anaOnly.body.id}/messages`, { cookie: ana.cookie, body: { text: "private note" } });
    const sent = await s.api("POST", `/api/channels/${shared.body.id}/messages`, { cookie: ana.cookie, body: { text: "hello Bo" } });

    await waitFor(() => bob.events.some((e) => e.type === "message.created"));
    const created = bob.events.filter((e): e is Extract<ServerEvent, { type: "message.created" }> => e.type === "message.created");
    assert.deepEqual(created.map((e) => e.message.id), [sent.body.id]);
    assert.ok(!cyc.events.some((e) => e.type === "message.created"));

    // Streaming deltas reach members too.
    s.context.messages.broadcastStream(shared.body.id, sent.body.id, "partial");
    await waitFor(() => bob.events.some((e) => e.type === "message.stream"));

    // Typing from Ana's socket reaches Bo, not Cy.
    const anac = await connect(s.url, ana.cookie);
    anac.ws.send(JSON.stringify({ type: "typing", channelId: shared.body.id }));
    await waitFor(() => bob.events.some((e) => e.type === "typing"));
    const typing = bob.events.find((e) => e.type === "typing") as Extract<ServerEvent, { type: "typing" }>;
    assert.deepEqual(typing.member, { type: "user", id: ana.id });
    assert.ok(!cyc.events.some((e) => e.type === "typing"));
    // Presence: Bo saw Ana come online.
    assert.ok(bob.events.some((e) => e.type === "presence" && e.userId === ana.id && e.online));

    for (const c of [bob, cyc, anac]) c.ws.close();
  });
  test("sockets close when their session signs out, on a password change and when the session is gone", async () => {
    const me = await s.addUser({ name: "Dee", password: "old password 1" });
    const laptop = me.cookie;
    const phone = s.context.sessions.create(me.id);
    const tablet = s.context.sessions.create(me.id);
    const closed = (ws: WebSocket) => new Promise<number>((resolve) => ws.on("close", (code) => resolve(code)));

    const a = await connect(s.url, laptop);
    const b = await connect(s.url, phone);
    const c = await connect(s.url, tablet);
    const aClosed = closed(a.ws);
    assert.equal((await s.api("POST", "/api/auth/logout", { cookie: laptop })).status, 200);
    assert.equal(await aClosed, 4001, "logging out closes that session's socket");

    // "Sign out other devices": the tablet's socket closes, the phone (making the change) stays.
    const cClosed = closed(c.ws);
    const changed = await s.api("PATCH", "/api/users/me", { cookie: phone, body: { currentPassword: "old password 1", newPassword: "new password 2" } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.equal(await cClosed, 4001);
    assert.equal(b.ws.readyState, WebSocket.OPEN);

    // A session removed any other way (or expired) is noticed by the heartbeat.
    const bClosed = closed(b.ws);
    s.context.sessions.deleteForUser(me.id);
    (s.context.hub as unknown as { heartbeat(): void }).heartbeat();
    assert.equal(await bClosed, 4001);
  });
});
