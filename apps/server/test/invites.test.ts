import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { sessionCookie, startTestServer, type TestServer } from "./helpers.js";

describe("invites", () => {
  let s: TestServer;
  let owner: { id: string; cookie: string };
  let member: { id: string; cookie: string };
  before(async () => {
    s = await startTestServer({ mode: "enterprise", config: { publicUrl: "https://chat.example.com" } });
    // Seed through setup so #general exists.
    const res = await s.api("POST", "/api/setup", { body: { workspaceName: "Acme", name: "Owner", email: "owner@example.com", password: "longenough" } });
    owner = { id: res.body.id, cookie: sessionCookie(res)! };
    member = await s.addUser({ role: "member" });
  });
  after(() => s.cleanup());

  const tokenOf = (url: string) => url.split("/invite/")[1]!;

  test("admins create invites; members can't", async () => {
    const denied = await s.api("POST", "/api/invites", { cookie: member.cookie, body: {} });
    assert.equal(denied.status, 403);

    const res = await s.api("POST", "/api/invites", { cookie: owner.cookie, body: { role: "member" } });
    assert.equal(res.status, 201);
    assert.match(res.body.url, /^https:\/\/chat\.example\.com\/invite\/[\w-]{43}$/);
    assert.notEqual(res.body.id, tokenOf(res.body.url), "the id is a hash, not the token");

    const list = await s.api("GET", "/api/invites", { cookie: owner.cookie });
    assert.ok(list.body.some((i: { id: string; url?: string }) => i.id === res.body.id && i.url === undefined));
  });

  test("accepting creates the account, joins #general and signs in; the link then stops working", async () => {
    const inv = await s.api("POST", "/api/invites", { cookie: owner.cookie, body: { email: "new@example.com", role: "admin" } });
    const token = tokenOf(inv.body.url);

    const preview = await s.api("GET", `/api/invites/token/${token}`);
    assert.equal(preview.status, 200);
    assert.deepEqual({ ...preview.body, expiresAt: undefined }, { workspaceName: "Acme", email: "new@example.com", role: "admin", expiresAt: undefined });

    const res = await s.api("POST", `/api/invites/token/${token}/accept`, { body: { name: "New Person", password: "longenough" } });
    assert.equal(res.status, 201);
    assert.equal(res.body.email, "new@example.com");
    assert.equal(res.body.role, "admin");
    assert.equal(res.body.handle, "new-person");
    const cookie = sessionCookie(res)!;
    const channels = await s.api("GET", "/api/channels", { cookie });
    assert.ok(channels.body.some((c: { name: string }) => c.name === "general"));

    const reused = await s.api("POST", `/api/invites/token/${token}/accept`, { body: { name: "Eve", email: "eve@example.com", password: "longenough" } });
    assert.equal(reused.status, 410);
    assert.equal(reused.body.error.code, "invite_used");
    const previewUsed = await s.api("GET", `/api/invites/token/${token}`);
    assert.equal(previewUsed.status, 410);
  });

  test("expired, unknown and revoked invites are rejected", async () => {
    const inv = await s.api("POST", "/api/invites", { cookie: owner.cookie, body: {} });
    const token = tokenOf(inv.body.url);
    s.context.db.run("UPDATE invites SET expires_at = ? WHERE id = ?", new Date(Date.now() - 1000).toISOString(), inv.body.id);
    const expired = await s.api("POST", `/api/invites/token/${token}/accept`, { body: { name: "Late", email: "late@example.com", password: "longenough" } });
    assert.equal(expired.status, 410);
    assert.equal(expired.body.error.code, "invite_expired");

    const unknown = await s.api("GET", "/api/invites/token/not-a-real-token");
    assert.equal(unknown.status, 404);

    const inv2 = await s.api("POST", "/api/invites", { cookie: owner.cookie, body: {} });
    const del = await s.api("DELETE", `/api/invites/${inv2.body.id}`, { cookie: owner.cookie });
    assert.deepEqual(del.body, { ok: true });
    const revoked = await s.api("GET", `/api/invites/token/${tokenOf(inv2.body.url)}`);
    assert.equal(revoked.status, 404);
  });

  test("an invite without an email needs one, and emails stay unique", async () => {
    const inv = await s.api("POST", "/api/invites", { cookie: owner.cookie, body: {} });
    const token = tokenOf(inv.body.url);
    const missing = await s.api("POST", `/api/invites/token/${token}/accept`, { body: { name: "No Email", password: "longenough" } });
    assert.equal(missing.status, 400);
    const taken = await s.api("POST", `/api/invites/token/${token}/accept`, { body: { name: "Dup", email: "owner@example.com", password: "longenough" } });
    assert.equal(taken.status, 409);
    const ok = await s.api("POST", `/api/invites/token/${token}/accept`, { body: { name: "Fresh", email: "fresh@example.com", password: "longenough" } });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.role, "member");
  });

  test("only the owner can invite admins", async () => {
    const admin = await s.addUser({ role: "admin" });
    const res = await s.api("POST", "/api/invites", { cookie: admin.cookie, body: { role: "admin" } });
    assert.equal(res.status, 403);
    const okRes = await s.api("POST", "/api/invites", { cookie: admin.cookie, body: { role: "member" } });
    assert.equal(okRes.status, 201);
  });
});
