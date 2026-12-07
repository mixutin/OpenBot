import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { sessionCookie, startTestServer, type TestServer } from "./helpers.js";

describe("enterprise sign-in", () => {
  let s: TestServer;
  before(async () => {
    s = await startTestServer({ mode: "enterprise" });
  });
  after(() => s.cleanup());

  test("setup works once and signs the owner in", async () => {
    const boot = await s.api("GET", "/api/bootstrap");
    assert.equal(boot.body.setupRequired, true);
    assert.equal(boot.body.user, null);

    const bad = await s.api("POST", "/api/setup", { body: { workspaceName: "Acme", name: "Ana", email: "not-an-email", password: "longenough" } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, "invalid_request");

    const res = await s.api("POST", "/api/setup", {
      body: { workspaceName: "Acme", name: "Ana Owner", email: "Ana@Example.com", password: "longenough" },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.role, "owner");
    assert.equal(res.body.email, "ana@example.com");
    const cookie = sessionCookie(res);
    assert.ok(cookie);
    const setCookie = String(res.headers["set-cookie"]);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);

    const again = await s.api("POST", "/api/setup", { body: { workspaceName: "X", name: "Eve", email: "eve@example.com", password: "longenough" } });
    assert.equal(again.status, 409);

    const boot2 = await s.api("GET", "/api/bootstrap", { cookie });
    assert.equal(boot2.body.setupRequired, false);
    assert.equal(boot2.body.workspaceName, "Acme");
    assert.equal(boot2.body.user.name, "Ana Owner");

    const channels = await s.api("GET", "/api/channels", { cookie });
    const general = channels.body.find((c: { name: string }) => c.name === "general");
    assert.ok(general, "#general exists");
    const agent = s.context.agents.getByHandle("openbot");
    assert.equal(agent?.runtime, "docker");
    assert.ok(general.members.some((m: { type: string; id: string }) => m.type === "agent" && m.id === agent!.id));
  });

  test("login, me and logout with the session cookie", async () => {
    await s.addUser({ email: "bo@example.com", password: "bo-password" });
    const wrong = await s.api("POST", "/api/auth/login", { body: { email: "bo@example.com", password: "nope-nope" } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.code, "invalid_credentials");

    const login = await s.api("POST", "/api/auth/login", { body: { email: "BO@example.com", password: "bo-password" } });
    assert.equal(login.status, 200);
    const cookie = sessionCookie(login)!;
    assert.ok(cookie);

    const me = await s.api("GET", "/api/users/me", { cookie });
    assert.equal(me.status, 200);
    assert.equal(me.body.email, "bo@example.com");

    const out = await s.api("POST", "/api/auth/logout", { cookie });
    assert.deepEqual(out.body, { ok: true });
    const after = await s.api("GET", "/api/users/me", { cookie });
    assert.equal(after.status, 401);
    assert.equal(after.body.error.code, "unauthorized");
  });

  test("the database stores only a hash of the session token", async () => {
    const { id, cookie } = await s.addUser();
    const rows = s.context.db.all<{ id: string }>("SELECT id FROM auth_sessions WHERE user_id = ?", id);
    assert.equal(rows.length, 1);
    assert.notEqual(rows[0]!.id, cookie);
  });

  test("state-changing requests without the CSRF header are rejected", async () => {
    const { cookie } = await s.addUser();
    const res = await s.api("POST", "/api/channels", {
      cookie,
      body: { kind: "channel", name: "no-csrf" },
      headers: { "x-requested-with": "" },
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, "csrf");
    const ok = await s.api("GET", "/api/channels", { cookie, headers: { "x-requested-with": "" } });
    assert.equal(ok.status, 200);
  });

  test("login is rate limited", async () => {
    let last = 0;
    for (let i = 0; i < 11; i++) {
      last = (await s.api("POST", "/api/auth/login", { body: { email: "ghost@example.com", password: "whatever1" } })).status;
    }
    assert.equal(last, 429);
  });

  test("one account can't be guessed from many addresses", async () => {
    const attempt = (ip: string) =>
      s.api("POST", "/api/auth/login", { body: { email: "victim@example.com", password: "guess" }, headers: { "x-forwarded-for": ip } });
    for (let i = 1; i <= 30; i++) assert.equal((await attempt(`203.0.113.${i}`)).status, 401);
    assert.equal((await attempt("203.0.113.99")).status, 429);
  });

  test("agent containers can't pick their client address with X-Forwarded-For", async () => {
    // The agents' Docker network, as the runtime module reports it.
    s.context.proxyTrust.addAgentNetworks(["172.30.0.0/16"]);
    let last = 0;
    for (let i = 1; i <= 31; i++) {
      const res = await s.app.inject({
        method: "POST",
        url: "/api/auth/login",
        remoteAddress: "172.30.0.5",
        headers: { host: "127.0.0.1", "x-requested-with": "openbot", "content-type": "application/json", "x-forwarded-for": `198.51.100.${i}` },
        payload: JSON.stringify({ email: `target${i}@example.com`, password: "guess" }),
      });
      last = res.statusCode;
    }
    assert.equal(last, 429, "every attempt counted against the agent's own address");
  });

  test("security headers and JSON errors", async () => {
    const res = await s.api("GET", "/api/nope");
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, "not_found");
    assert.match(String(res.headers["content-security-policy"]), /frame-ancestors 'none'/);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    const page = await s.api("GET", "/");
    assert.match(String(page.body), /web app isn't built/);
  });

  test("the launch link doesn't work in enterprise mode", async () => {
    const res = await s.api("GET", "/api/auth/local?token=anything");
    assert.equal(res.status, 401);
  });
});

describe("individual mode", () => {
  let s: TestServer;
  const launchToken = "test-launch-token-0123456789";
  before(async () => {
    s = await startTestServer({ mode: "individual", launchToken });
  });
  after(() => s.cleanup());

  test("first start seeds the owner, #general, the OpenBot agent and a DM", () => {
    const owner = s.context.users.owner();
    assert.ok(owner);
    assert.equal(owner.email, "owner@localhost");
    const agent = s.context.agents.getByHandle("openbot");
    assert.equal(agent?.runtime, "local");
    assert.equal(agent?.title, "AI teammate");
    assert.deepEqual(agent?.capabilities, { desktop: false, web: true, shell: true, phone: false });
    const channels = s.context.channels.listForUser(owner);
    assert.ok(channels.some((c) => c.kind === "channel" && c.name === "general"));
    assert.ok(channels.some((c) => c.kind === "dm" && c.members.some((m) => m.type === "agent" && m.id === agent!.id)));
  });

  test("setup is not available", async () => {
    const res = await s.api("POST", "/api/setup", { body: { workspaceName: "A", name: "B", email: "b@example.com", password: "longenough" } });
    assert.equal(res.status, 409);
  });

  test("launch token signs in the owner and redirects", async () => {
    const bad = await s.api("GET", "/api/auth/local?token=wrong");
    assert.equal(bad.status, 401);
    assert.equal(sessionCookie(bad), undefined);

    const res = await s.api("GET", `/api/auth/local?token=${launchToken}`);
    assert.equal(res.status, 302);
    assert.equal(res.headers.location, "/");
    const cookie = sessionCookie(res)!;
    const boot = await s.api("GET", "/api/bootstrap", { cookie });
    assert.equal(boot.body.user.email, "owner@localhost");
    assert.equal(boot.body.user.role, "owner");
  });

  test("requests for other host names are rejected (DNS rebinding)", async () => {
    const evil = await s.api("GET", "/api/bootstrap", { headers: { host: "evil.example:7420" } });
    assert.equal(evil.status, 403);
    assert.equal(evil.body.error.code, "host_not_allowed");
    for (const host of ["localhost:7420", "127.0.0.1:7420", "[::1]:7420"]) {
      const ok = await s.api("GET", "/api/bootstrap", { headers: { host } });
      assert.equal(ok.status, 200, host);
    }
  });

  test("seeding happens only once", async () => {
    const dataDir = s.dataDir;
    await s.close();
    const again = await startTestServer({ mode: "individual", config: { dataDir } });
    try {
      assert.equal(again.context.users.count(), 1);
      assert.equal(again.context.agents.list().length, 1);
    } finally {
      await again.close();
    }
  });
});
