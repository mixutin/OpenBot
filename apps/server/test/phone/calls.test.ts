import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { ServerEvent } from "@openbot/shared";
import WebSocket from "ws";
import type { ExternalRequest } from "../../src/agents/contracts.js";
import { SPOKEN_FORMATTING } from "../../src/phone/relay.js";
import { attribute, AUTH_TOKEN, FROM_NUMBER, PUBLIC_URL, startPhoneServer, waitFor, type PhoneTestServer } from "./helpers.js";

interface Relay {
  ws: WebSocket;
  received: any[];
  send(msg: unknown): void;
  closed: Promise<void>;
}

function openRelay(s: PhoneTestServer, relayUrl: string): Promise<Relay> {
  const local = relayUrl.replace(PUBLIC_URL.replace(/^https:/, "wss:"), s.url.replace(/^http:/, "ws:"));
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(local);
    const received: any[] = [];
    const closed = new Promise<void>((r) => ws.on("close", () => r()));
    ws.on("message", (data) => received.push(JSON.parse(data.toString())));
    ws.on("open", () => resolve({ ws, received, send: (m) => ws.send(JSON.stringify(m)), closed }));
    ws.on("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.on("error", reject);
  });
}

/** Text tokens of one reply, up to and including last:true. */
function spokenText(messages: any[]): string {
  return messages
    .filter((m) => m.type === "text")
    .map((m) => m.token)
    .join("");
}

describe("phone: configuration", () => {
  test("not configured without a public https URL, with a reason", async () => {
    for (const publicUrl of [null, "http://openbot.example.com", "https://localhost:7420"]) {
      const s = await startPhoneServer({ publicUrl });
      try {
        s.configureTwilio();
        assert.equal(s.ctx.phone!.configured(), false);
        assert.match(s.phone.status().reason ?? "", /public https/);
      } finally {
        await s.close();
      }
    }
  });

  test("not configured without provider settings; configured with both", async () => {
    const s = await startPhoneServer();
    try {
      assert.equal(s.ctx.phone!.configured(), false);
      assert.match(s.phone.status().reason ?? "", /provider/);
      const admin = s.addUser({ role: "admin" });
      const agent = s.ctx.agents.create({ name: "Caller", ownerId: admin.id });
      const res = await s.api("POST", `/api/agents/${agent.id}/call`, { cookie: admin.cookie, body: { userId: admin.id, reason: "test" } });
      assert.equal(res.status, 409);
      assert.equal(res.body.error.code, "phone_not_configured");

      s.configureTwilio();
      assert.equal(s.ctx.phone!.configured(), true);
      const view = await s.api("GET", "/api/settings/phone", { cookie: admin.cookie });
      assert.equal(view.status, 200);
      assert.equal(view.body.configured, true);
      assert.equal(view.body.webhooks.voice, `${PUBLIC_URL}/api/phone/twilio/voice`);
      assert.equal(view.body.options.language, "fi-FI");
      assert.match(view.body.help.model, /faster/);
      assert.ok(!JSON.stringify(view.body).includes(AUTH_TOKEN), "the auth token is never returned");
    } finally {
      await s.close();
    }
  });

  test("phone settings: admins only, validated", async () => {
    const s = await startPhoneServer();
    try {
      const admin = s.addUser({ role: "admin" });
      const member = s.addUser();
      assert.equal((await s.api("GET", "/api/settings/phone", { cookie: member.cookie })).status, 403);
      assert.equal((await s.api("PATCH", "/api/settings/phone", { cookie: member.cookie, body: { model: "x" } })).status, 403);
      assert.equal((await s.api("PATCH", "/api/settings/phone", { cookie: admin.cookie, body: { inboundAgentId: "nope" } })).status, 400);
      assert.equal((await s.api("PATCH", "/api/settings/phone", { cookie: admin.cookie, body: { language: "<x>" } })).status, 400);
      assert.equal((await s.api("PATCH", "/api/settings/phone", { cookie: admin.cookie, body: { unknown: 1 } })).status, 400);
      const ok = await s.api("PATCH", "/api/settings/phone", { cookie: admin.cookie, body: { model: "claude-haiku-5-5", voice: "" } });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.options.model, "claude-haiku-5-5");
      assert.equal(ok.body.options.voice, "");
    } finally {
      await s.close();
    }
  });
});

describe("phone: outbound call", () => {
  let s: PhoneTestServer;
  let admin: { id: string; cookie: string };
  let ana: { id: string; cookie: string };
  let agentId: string;
  let channelId: string;
  const events: ServerEvent[] = [];

  before(async () => {
    s = await startPhoneServer();
    s.configureTwilio();
    admin = s.addUser({ role: "admin", name: "Admin" });
    ana = s.addUser({ name: "Ana Virtanen", phone: "+358401234567" });
    agentId = s.ctx.agents.create({ name: "Olli", ownerId: admin.id }).id;
    channelId = s.ctx.channels.createRaw({ kind: "channel", name: "ops", createdBy: admin.id, members: [{ type: "user", id: admin.id }] }).id;
    const original = s.ctx.hub.toUsers.bind(s.ctx.hub);
    s.ctx.hub.toUsers = (ids, event) => {
      events.push(event);
      original(ids, event);
    };
  });
  after(() => s.close());

  test("permissions for test calls", async () => {
    const owner = s.addUser({ name: "Owner" });
    const own = s.ctx.agents.create({ name: "Mine", ownerId: owner.id, visibility: "private" });
    // Someone else can't even see a private agent.
    assert.equal((await s.api("POST", `/api/agents/${own.id}/call`, { cookie: ana.cookie, body: { userId: ana.id, reason: "x" } })).status, 404);
    // Members can't make a workspace agent they don't own call.
    assert.equal((await s.api("POST", `/api/agents/${agentId}/call`, { cookie: ana.cookie, body: { userId: ana.id, reason: "x" } })).status, 403);
    // Owners may only have their agent call themselves.
    const other = await s.api("POST", `/api/agents/${own.id}/call`, { cookie: owner.cookie, body: { userId: ana.id, reason: "x" } });
    assert.equal(other.body.error.code, "call_self_only");
    // Calling someone without a number.
    const noPhone = await s.api("POST", `/api/agents/${own.id}/call`, { cookie: owner.cookie, body: { userId: owner.id, reason: "x" } });
    assert.equal(noPhone.body.error.code, "no_phone_number");
    // Validation.
    assert.equal((await s.api("POST", `/api/agents/${agentId}/call`, { cookie: admin.cookie, body: { userId: ana.id } })).status, 400);
    assert.equal(s.fetchCalls.length, 0);
  });

  test("one person gets a limited number of calls an hour, however many agents call", async () => {
    const zed = s.addUser({ name: "Zed", phone: "+358409090909" });
    const first = s.ctx.agents.create({ name: "First", ownerId: zed.id, visibility: "private" });
    const second = s.ctx.agents.create({ name: "Second", ownerId: zed.id, visibility: "private" });
    await s.api("PATCH", "/api/settings/phone", { cookie: admin.cookie, body: { maxCallsPerAgentPerHour: 1 } });
    try {
      const ok = await s.api("POST", `/api/agents/${first.id}/call`, { cookie: zed.cookie, body: { userId: zed.id, reason: "test" } });
      assert.equal(ok.status, 201, JSON.stringify(ok.body));
      s.ctx.db.run("UPDATE phone_calls SET status = 'completed', ended_at = ? WHERE id = ?", new Date().toISOString(), ok.body.id);
      const again = await s.api("POST", `/api/agents/${second.id}/call`, { cookie: zed.cookie, body: { userId: zed.id, reason: "test" } });
      assert.equal(again.status, 429);
      assert.match(again.body.error.message, /Zed has been called too many times/);
    } finally {
      await s.api("PATCH", "/api/settings/phone", { cookie: admin.cookie, body: { maxCallsPerAgentPerHour: 10 } });
    }
  });

  test("agents need the phone capability for placeCall", async () => {
    await assert.rejects(s.ctx.phone!.placeCall({ agentId, userId: ana.id, reason: "x" }), /phone capability/);
  });

  test("full call: place, TwiML, relay conversation, goodbye, status, summary", async () => {
    const res = await s.api("POST", `/api/agents/${agentId}/call`, {
      cookie: admin.cookie,
      body: { userId: ana.id, reason: "Raportti on valmis", context: "Q3 sales report", channelId },
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const callId: string = res.body.id;
    assert.equal(res.body.status, "queued");
    assert.equal(res.body.number, "+358401234567");

    // The provider got the right request.
    const placed = s.fetchCalls.at(-1)!;
    assert.match(placed.url, /\/Accounts\/ACtest\/Calls\.json$/);
    assert.equal(placed.form.get("To"), "+358401234567");
    assert.equal(placed.form.get("From"), FROM_NUMBER);
    const voiceUrl = new URL(placed.form.get("Url")!);
    assert.equal(voiceUrl.origin + voiceUrl.pathname, `${PUBLIC_URL}/api/phone/twilio/voice`);
    assert.equal(voiceUrl.searchParams.get("call"), callId);
    assert.ok(voiceUrl.searchParams.get("sig"));
    const statusUrl = new URL(placed.form.get("StatusCallback")!);
    assert.equal(statusUrl.pathname, "/api/phone/twilio/status");
    assert.equal(s.ctx.db.get<{ provider_call_id: string }>("SELECT provider_call_id FROM phone_calls WHERE id = ?", callId)?.provider_call_id, "CA0000000000000000000000000000test");

    // A second call to the same person while this one is live is refused.
    const again = await s.api("POST", `/api/agents/${agentId}/call`, { cookie: admin.cookie, body: { userId: ana.id, reason: "again" } });
    assert.equal(again.body.error.code, "call_in_progress");

    const voicePath = voiceUrl.pathname + voiceUrl.search;
    const callParams = { CallSid: "CA0000000000000000000000000000test", CallStatus: "in-progress", Direction: "outbound-api", From: FROM_NUMBER, To: "+358401234567" };

    // Bad signatures and a forged call URL are refused.
    assert.equal((await s.webhook(voicePath, callParams, "bm9wZQ==")).status, 403);
    const forged = `/api/phone/twilio/voice?call=${callId}&sig=AAAA`;
    assert.equal((await s.webhook(forged, callParams)).status, 403);

    const voice = await s.webhook(voicePath, callParams);
    assert.equal(voice.status, 200);
    assert.match(voice.type, /text\/xml/);
    const relayUrl = attribute(voice.body, "ConversationRelay", "url")!;
    assert.match(relayUrl, new RegExp(`^wss://openbot\\.example\\.com/api/phone/relay\\?call=${callId}&token=[\\w-]+$`));
    assert.match(attribute(voice.body, "ConversationRelay", "welcomeGreeting")!, /^Hei Ana, tässä Olli, .*tekoälyavustaja\. Soitan tästä asiasta: Raportti on valmis$/);
    assert.equal(attribute(voice.body, "ConversationRelay", "language"), "fi-FI");
    assert.match(attribute(voice.body, "Connect", "action")!, /\/api\/phone\/twilio\/action\?call=/);

    // A wrong token is refused before the upgrade.
    await assert.rejects(openRelay(s, relayUrl.replace(/token=.*/, "token=wrong")), /HTTP 403/);

    const relay = await openRelay(s, relayUrl);
    relay.send({ type: "setup", callSid: "CA0000000000000000000000000000test", from: FROM_NUMBER, to: "+358401234567" });

    // First turn: streamed tokens, then last:true.
    s.runner.reply = async (req) => {
      req.onDelta?.("Hei Ana! ");
      req.onDelta?.("Raportti on valmis.");
      return { text: "Hei Ana! Raportti on valmis." };
    };
    relay.send({ type: "prompt", voicePrompt: "Moi, mikä homma?", lang: "fi-FI", last: true });
    await waitFor(() => relay.received.some((m) => m.type === "text" && m.last));
    assert.deepEqual(relay.received.slice(0, 2), [
      { type: "text", token: "Hei Ana! ", last: false },
      { type: "text", token: "Raportti on valmis.", last: false },
    ]);
    assert.equal(spokenText(relay.received), "Hei Ana! Raportti on valmis.");
    const first = s.runner.requests.at(-1)!;
    assert.equal(first.agentId, agentId);
    assert.equal(first.conversationKey, `phone:${callId}`);
    assert.deepEqual(first.author, { platform: "phone", id: ana.id, name: "Ana Virtanen" });
    assert.equal(first.formatting, SPOKEN_FORMATTING);
    assert.equal(first.model, undefined, "no override: the agent's own model");
    assert.match(first.prompt, /Why you called: Raportti on valmis/);
    assert.match(first.prompt, /Q3 sales report/);
    assert.match(first.prompt, /They said: Moi, mikä homma\?$/);

    // Partial transcripts are ignored.
    relay.received.length = 0;
    relay.send({ type: "prompt", voicePrompt: "Kiitos", last: false });
    // Second turn: the agent says goodbye with the end marker, which is never spoken.
    s.runner.reply = async (req) => {
      req.onDelta?.("Kiitos, näkemiin! [END");
      req.onDelta?.(" CALL]");
      return { text: "Kiitos, näkemiin! [END CALL]" };
    };
    relay.send({ type: "prompt", voicePrompt: "Kiitos, hei hei", last: true });
    await waitFor(() => relay.received.some((m) => m.type === "end"));
    assert.equal(s.runner.requests.at(-1)!.prompt, "Kiitos, hei hei", "later turns are just what was said");
    assert.equal(spokenText(relay.received), "Kiitos, näkemiin! ");
    assert.ok(!JSON.stringify(relay.received).includes("END CALL"));

    // Twilio reports the end; the summary is posted to the channel by the agent.
    s.runner.reply = async () => ({ text: "Kerroin Analle, että raportti on valmis." });
    const statusPath = statusUrl.pathname + statusUrl.search;
    assert.equal((await s.webhook(statusPath, { ...callParams, CallStatus: "completed" }, "bad")).status, 403);
    assert.equal((await s.webhook(statusPath, { ...callParams, CallStatus: "completed", CallDuration: "42" })).status, 200);
    await relay.closed;

    const row = s.phone.calls.get(callId)!;
    assert.equal(row.status, "completed");
    assert.ok(row.ended_at);
    const transcript = JSON.parse(row.transcript) as { speaker: string; text: string }[];
    assert.deepEqual(
      transcript.map((t) => [t.speaker, t.text]),
      [
        ["person", "Moi, mikä homma?"],
        ["agent", "Hei Ana! Raportti on valmis."],
        ["person", "Kiitos, hei hei"],
        ["agent", "Kiitos, näkemiin!"],
      ],
    );

    await waitFor(() => Boolean(s.ctx.db.get("SELECT id FROM messages WHERE channel_id = ? AND author_type = 'agent'", channelId)));
    const summary = s.ctx.db.get<{ text: string; author_id: string; status: string }>("SELECT text, author_id, status FROM messages WHERE channel_id = ? AND author_type = 'agent'", channelId)!;
    assert.equal(summary.author_id, agentId);
    assert.equal(summary.status, "complete");
    assert.match(summary.text, /^\*\*Phone call with Ana Virtanen\*\* \(\d+ s\)\n\nKerroin Analle/);
    const summaryRequest = s.runner.requests.at(-1)!;
    assert.match(summaryRequest.prompt, /call has ended/);

    // call.updated events went out, ending with completed.
    const updates = events.filter((e): e is Extract<ServerEvent, { type: "call.updated" }> => e.type === "call.updated" && e.call.id === callId);
    assert.deepEqual(
      [...new Set(updates.map((e) => e.call.status))],
      ["queued", "in-progress", "completed"],
    );

    // Late callbacks don't reopen a finished call; the relay token can't be reused.
    await s.webhook(statusPath, { ...callParams, CallStatus: "ringing" });
    assert.equal(s.phone.calls.get(callId)!.status, "completed");
    await assert.rejects(openRelay(s, relayUrl), /HTTP 403/);
    // The voice webhook for a finished call just apologises and hangs up.
    const late = await s.webhook(voicePath, callParams);
    assert.match(late.body, /<Hangup\/>/);
  });

  test("interrupt aborts the run and keeps only what was heard; hang-up ends the call", async () => {
    const bo = s.addUser({ name: "Bo", phone: "+358409999999" });
    const res = await s.api("POST", `/api/agents/${agentId}/call`, { cookie: admin.cookie, body: { userId: bo.id, reason: "Quick question" } });
    assert.equal(res.status, 201);
    const callId = res.body.id as string;
    const voiceUrl = new URL(s.fetchCalls.at(-1)!.form.get("Url")!);
    const voice = await s.webhook(voiceUrl.pathname + voiceUrl.search, { CallSid: "CAbo", CallStatus: "in-progress" });
    const relay = await openRelay(s, attribute(voice.body, "ConversationRelay", "url")!);

    let aborted = false;
    s.runner.reply = (req: ExternalRequest) =>
      new Promise((_resolve, reject) => {
        req.onDelta?.("Hei Bo, minulla olisi pitkä ");
        req.signal!.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("aborted"));
        });
      });
    relay.send({ type: "prompt", voicePrompt: "Hei", last: true });
    await waitFor(() => relay.received.length > 0);
    relay.send({ type: "interrupt", utteranceUntilInterrupt: "Hei Bo", durationUntilInterruptMs: 800 });
    await waitFor(() => aborted);

    relay.send({ type: "dtmf", digit: "5" });
    s.runner.reply = async (req) => {
      req.onDelta?.("Selvä.");
      return { text: "Selvä." };
    };
    await waitFor(() => s.runner.requests.at(-1)!.prompt.includes("pressed the key 5"));

    // Everything Twilio sends is validated; junk is ignored.
    relay.ws.send("not json");
    relay.send({ type: "prompt" });
    await waitFor(() => relay.received.some((m) => m.last));

    // The person hangs up: the socket closes, and after the grace period the call is over.
    relay.ws.close();
    await waitFor(() => s.phone.calls.get(callId)!.status === "completed");
    const transcript = JSON.parse(s.phone.calls.get(callId)!.transcript) as { speaker: string; text: string }[];
    assert.deepEqual(
      transcript.map((t) => [t.speaker, t.text]),
      [
        ["person", "Hei"],
        ["agent", "Hei Bo"],
        ["person", "(pressed 5)"],
        ["agent", "Selvä."],
      ],
    );
  });

  test("the runner failing makes the agent apologise and end the call", async () => {
    const cy = s.addUser({ name: "Cy", phone: "+358408888888" });
    const res = await s.api("POST", `/api/agents/${agentId}/call`, { cookie: admin.cookie, body: { userId: cy.id, reason: "x" } });
    const voiceUrl = new URL(s.fetchCalls.at(-1)!.form.get("Url")!);
    const voice = await s.webhook(voiceUrl.pathname + voiceUrl.search, { CallSid: "CAcy", CallStatus: "in-progress" });
    const relay = await openRelay(s, attribute(voice.body, "ConversationRelay", "url")!);
    s.runner.reply = async () => {
      throw new Error("no API key");
    };
    relay.send({ type: "prompt", voicePrompt: "Hei", last: true });
    await waitFor(() => relay.received.some((m) => m.type === "end"));
    assert.match(spokenText(relay.received), /tekninen ongelma/);
    // Twilio posts to the <Connect action> when the session ends; we answer with a hang-up.
    const action = new URL(attribute(voice.body, "Connect", "action")!);
    const done = await s.webhook(action.pathname + action.search, { CallSid: "CAcy" });
    assert.match(done.body, /<Hangup\/>/);
    assert.equal(s.phone.calls.get(res.body.id)!.status, "completed");
  });

  test("status callbacks: no answer is final", async () => {
    const dee = s.addUser({ name: "Dee", phone: "+358407777777" });
    const res = await s.api("POST", `/api/agents/${agentId}/call`, { cookie: admin.cookie, body: { userId: dee.id, reason: "Ping", channelId } });
    const statusUrl = new URL(s.fetchCalls.at(-1)!.form.get("StatusCallback")!);
    const path = statusUrl.pathname + statusUrl.search;
    await s.webhook(path, { CallSid: "CAdee", CallStatus: "ringing" });
    assert.equal(s.phone.calls.get(res.body.id)!.status, "ringing");
    await s.webhook(path, { CallSid: "CAdee", CallStatus: "no-answer" });
    const row = s.phone.calls.get(res.body.id)!;
    assert.equal(row.status, "no-answer");
    assert.ok(row.ended_at);
    await waitFor(() => Boolean(s.ctx.db.get("SELECT id FROM messages WHERE channel_id = ? AND text LIKE '%no answer%'", channelId)));
  });

  test("provider errors mark the call failed", async () => {
    const eve = s.addUser({ name: "Eve", phone: "+358406666666" });
    s.twilioResponse = { status: 400, body: { message: "The 'To' number is not a valid phone number" } };
    const res = await s.api("POST", `/api/agents/${agentId}/call`, { cookie: admin.cookie, body: { userId: eve.id, reason: "x" } });
    s.twilioResponse = { status: 201, body: { sid: "CAok", status: "queued" } };
    assert.equal(res.status, 502);
    assert.match(res.body.error.message, /not a valid phone number/);
    const row = s.ctx.db.get<{ status: string }>("SELECT status FROM phone_calls WHERE user_id = ?", eve.id)!;
    assert.equal(row.status, "failed");
  });

  test("GET /api/calls: admins see all, members their own", async () => {
    const all = await s.api("GET", "/api/calls", { cookie: admin.cookie });
    assert.equal(all.status, 200);
    assert.ok(all.body.length >= 4);
    const own = await s.api("GET", "/api/calls", { cookie: ana.cookie });
    assert.ok(own.body.length >= 1);
    assert.ok(own.body.every((c: { userId: string }) => c.userId === ana.id));
    assert.equal((await s.api("GET", "/api/calls?limit=1", { cookie: admin.cookie })).body.length, 1);
    assert.equal((await s.api("GET", "/api/calls")).status, 401);
  });
});

describe("phone: inbound calls", () => {
  let s: PhoneTestServer;
  before(async () => {
    s = await startPhoneServer();
    s.configureTwilio();
  });
  after(() => s.close());

  test("unknown callers and calls with no answering agent are turned away politely", async () => {
    const params = { CallSid: "CAin1", From: "+358401010101", To: FROM_NUMBER, Direction: "inbound", CallStatus: "ringing" };
    const res = await s.webhook("/api/phone/twilio/voice", params);
    assert.equal(res.status, 200);
    assert.match(res.body, /<Say language="fi-FI">.*<Say language="en-US">.*<Hangup\/>/);

    s.addUser({ name: "Fia", phone: "+358401010101" });
    const noAgent = await s.webhook("/api/phone/twilio/voice", params);
    assert.match(noAgent.body, /<Hangup\/>/);
    assert.equal(s.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM phone_calls")!.n, 0);
    // Unsigned requests are refused.
    assert.equal((await s.webhook("/api/phone/twilio/voice", params, "")).status, 403);
  });

  test("members reach the inbound agent through ConversationRelay", async () => {
    const admin = s.addUser({ role: "admin" });
    const agent = s.ctx.agents.create({ name: "Vastaaja", ownerId: admin.id });
    const set = await s.api("PATCH", "/api/settings/phone", { cookie: admin.cookie, body: { inboundAgentId: agent.id, model: "claude-haiku-5-5" } });
    assert.equal(set.status, 200);

    const params = { CallSid: "CAin2", From: "+358401010101", To: FROM_NUMBER, Direction: "inbound", CallStatus: "ringing" };
    const res = await s.webhook("/api/phone/twilio/voice", params);
    assert.match(res.body, /<ConversationRelay /);
    assert.match(attribute(res.body, "ConversationRelay", "welcomeGreeting")!, /^Hei Fia, tässä Vastaaja, .*Miten voin auttaa\?$/);
    const row = s.phone.calls.getByProviderId("CAin2")!;
    assert.equal(row.direction, "inbound");
    assert.equal(row.agent_id, agent.id);
    assert.equal(row.status, "in-progress");

    const relay = await openRelay(s, attribute(res.body, "ConversationRelay", "url")!);
    relay.send({ type: "prompt", voicePrompt: "Mitä kalenterissa on?", last: true });
    await waitFor(() => relay.received.some((m) => m.last));
    const req = s.runner.requests.at(-1)!;
    assert.equal(req.model, "claude-haiku-5-5", "phone.model overrides the agent's model");
    // Caller ID alone isn't proof: the agent talks without tools and is told the caller is unverified.
    assert.match(req.prompt, /isn't verified/);
    assert.doesNotMatch(req.prompt, /Fia called you\./);
    assert.equal(req.noTools, true);
    relay.ws.close();
    await waitFor(() => s.phone.calls.get(row.id)!.status === "completed");

    // A number the carrier verified (STIR/SHAKEN A) gets the agent's tools.
    const verifiedParams = { ...params, CallSid: "CAin3", StirVerstat: "TN-Validation-Passed-A" };
    const verified = await s.webhook("/api/phone/twilio/voice", verifiedParams);
    const relay2 = await openRelay(s, attribute(verified.body, "ConversationRelay", "url")!);
    relay2.send({ type: "prompt", voicePrompt: "Hei", last: true });
    await waitFor(() => relay2.received.some((m) => m.last));
    const req2 = s.runner.requests.at(-1)!;
    assert.match(req2.prompt, /Fia called you\./);
    assert.ok(!req2.noTools);
    relay2.ws.close();
    await waitFor(() => s.phone.calls.getByProviderId("CAin3")!.status === "completed");
  });

  test("a number on two profiles identifies nobody", async () => {
    s.addUser({ name: "Gus", phone: "+358402020202" });
    s.addUser({ name: "Hal", phone: "+358402020202" });
    const res = await s.webhook("/api/phone/twilio/voice", { CallSid: "CAdup", From: "+358402020202", To: FROM_NUMBER, Direction: "inbound", CallStatus: "ringing" });
    assert.match(res.body, /<Hangup\/>/);
    assert.equal(s.phone.calls.getByProviderId("CAdup"), undefined);
  });
});
