import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { startTestServer, type TestServer } from "./helpers.js";

describe("settings and usage", () => {
  let s: TestServer;
  let owner: { id: string; cookie: string };
  let member: { id: string; cookie: string };
  before(async () => {
    s = await startTestServer({ mode: "enterprise" });
    owner = await s.addUser({ role: "owner" });
    member = await s.addUser();
  });
  after(() => s.cleanup());

  test("defaults and admin-only access", async () => {
    assert.equal((await s.api("GET", "/api/settings", { cookie: member.cookie })).status, 403);
    const res = await s.api("GET", "/api/settings", { cookie: owner.cookie });
    assert.deepEqual(res.body, {
      workspaceName: "OpenBot",
      defaultModel: "claude-opus-5-5",
      agentHopLimit: 4,
      anthropicKeySet: false,
      phone: { provider: "none", number: "", configured: false },
    });
  });

  test("the Anthropic key is write-only and encrypted at rest", async () => {
    const key = "sk-ant-api03-test-key-1234567890";
    const res = await s.api("PATCH", "/api/settings", { cookie: owner.cookie, body: { anthropicApiKey: key, workspaceName: "Acme", agentHopLimit: 2 } });
    assert.equal(res.status, 200);
    assert.equal(res.body.anthropicKeySet, true);
    assert.equal(res.body.workspaceName, "Acme");
    assert.equal(res.body.agentHopLimit, 2);
    assert.ok(!JSON.stringify(res.body).includes(key));
    assert.ok(!JSON.stringify((await s.api("GET", "/api/settings", { cookie: owner.cookie })).body).includes(key));

    const raw = s.context.db.get<{ value: string }>("SELECT value FROM settings WHERE key = 'anthropicApiKey'")!.value;
    assert.notEqual(raw, key);
    assert.ok(!raw.includes(key));
    assert.equal(s.context.settings.anthropicApiKey(), key);

    const boot = await s.api("GET", "/api/bootstrap");
    assert.equal(boot.body.features.anthropicKey, true);

    const cleared = await s.api("PATCH", "/api/settings", { cookie: owner.cookie, body: { anthropicApiKey: "" } });
    assert.equal(cleared.body.anthropicKeySet, false);
  });

  test("phone credentials are write-only and kept when omitted", async () => {
    const res = await s.api("PATCH", "/api/settings", {
      cookie: owner.cookie,
      body: { phone: { provider: "twilio", number: "+358401234567", accountSid: "AC123", authToken: "tok-secret-abc" } },
    });
    assert.deepEqual(res.body.phone, { provider: "twilio", number: "+358401234567", configured: true });
    assert.ok(!JSON.stringify(s.context.db.all("SELECT * FROM settings")).includes("tok-secret-abc"));
    const renumber = await s.api("PATCH", "/api/settings", { cookie: owner.cookie, body: { phone: { number: "+358409999999" } } });
    assert.equal(renumber.body.phone.configured, true);
    assert.equal(s.context.settings.phoneConfig().authToken, "tok-secret-abc");
    const bad = await s.api("PATCH", "/api/settings", { cookie: owner.cookie, body: { phone: { number: "0401234567" } } });
    assert.equal(bad.status, 400);
  });

  test("ANTHROPIC_API_KEY from the environment counts as set", async () => {
    const env = await startTestServer({ mode: "enterprise", env: { ANTHROPIC_API_KEY: "sk-env" } });
    try {
      const boot = await env.api("GET", "/api/bootstrap");
      assert.equal(boot.body.features.anthropicKey, true);
      assert.equal(env.context.settings.anthropicApiKey(), "sk-env");
    } finally {
      await env.cleanup();
    }
  });

  test("usage aggregates with cost estimates; members see only their own", async () => {
    const insert = (day: string, userId: string, model: string, input: number, output: number) =>
      s.context.db.run(
        "INSERT INTO usage_daily (day, user_id, agent_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, requests) VALUES (?, ?, '', ?, ?, ?, 1000000, 1000000, 3)",
        day,
        userId,
        model,
        input,
        output,
      );
    insert("2026-12-01", member.id, "claude-opus-5-5", 1_000_000, 1_000_000);
    insert("2026-12-01", owner.id, "claude-haiku-5-5", 1_000_000, 0);
    const all = await s.api("GET", "/api/usage?from=2026-12-01&to=2026-12-02", { cookie: owner.cookie });
    assert.equal(all.body.length, 2);
    const opus = all.body.find((r: { model: string }) => r.model === "claude-opus-5-5");
    // 4 in + 20 out + 0.20 cache read + 5 cache write
    assert.equal(opus.costUsd, 29.2);
    assert.equal(opus.agentId, null);
    const mine = await s.api("GET", "/api/usage?from=2026-12-01&to=2026-12-02", { cookie: member.cookie });
    assert.equal(mine.body.length, 1);
    assert.equal(mine.body[0].userId, member.id);
  });
});
