/**
 * The whole server with every module: a person messages an agent and real
 * Claude Code answers through the runtime and the LLM proxy, against a fake
 * Anthropic API. Skipped by default (needs the Claude Code binary):
 *
 *   OPENBOT_TEST_E2E=1 npm test -w @openbot/server
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import type { Message } from "@openbot/shared";
import { startTestServer, sessionCookie, type TestServer } from "../helpers.js";

const enabled = process.env.OPENBOT_TEST_E2E === "1";
const REAL_KEY = "sk-ant-e2e-real-key-0123456789";

/** Streams a fixed reply for every Messages request and records what it was sent. */
function fakeAnthropic(reply: string) {
  const seen: { key: string; model: string; system: string }[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = JSON.parse(body || "{}") as { model?: string; system?: unknown };
      const model = json.model ?? "unknown";
      seen.push({ key: String(req.headers["x-api-key"]), model, system: JSON.stringify(json.system ?? "") });
      if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 10 }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", {
        message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 11, output_tokens: 1 } },
      });
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: reply } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } });
      ev("message_stop", {});
      res.end();
    });
  });
  return { server, seen };
}

describe("chatting with an agent end to end", { skip: !enabled && "set OPENBOT_TEST_E2E=1 to run" }, () => {
  const upstream = fakeAnthropic("Hello from your agent.");
  const launchToken = "e2e-launch-token-0123456789abcdef";
  let s: TestServer;
  let cookie: string;
  let headers: Record<string, string>;

  before(async () => {
    await new Promise<void>((r) => upstream.server.listen(0, "127.0.0.1", r));
    s = await startTestServer({
      mode: "individual",
      listen: true,
      launchToken,
      config: { anthropicApiKey: REAL_KEY, anthropicBaseUrl: `http://127.0.0.1:${(upstream.server.address() as AddressInfo).port}` },
    });
    headers = { host: new URL(s.url).host };
    const login = await s.api("GET", `/api/auth/local?token=${launchToken}`, { headers });
    cookie = sessionCookie(login)!;
    assert.ok(cookie, `signed in with the launch token: ${login.status} ${JSON.stringify(login.body)}`);
  });

  after(async () => {
    await s?.cleanup();
    upstream.server.close();
  });

  test("a DM to an agent gets a streamed reply through the proxy", async () => {
    const agents = (await s.api("GET", "/api/agents", { cookie, headers })).body as { id: string; handle: string; capabilities: Record<string, boolean> }[];
    const agent = agents[0]!;
    assert.ok(agent, "the seeded agent exists");
    // Full access avoids needing an OS sandbox in CI containers; the sandboxed path is covered by the runtime tests.
    const patched = await s.api("PATCH", `/api/agents/${agent.id}`, { cookie, headers, body: { capabilities: { ...agent.capabilities, fullAccess: process.env.OPENBOT_TEST_SANDBOX !== "1" } } });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));

    const channels = (await s.api("GET", "/api/channels", { cookie, headers })).body as { id: string; kind: string; members?: { id: string }[] }[];
    const dm = channels.find((c) => c.kind === "dm" && JSON.stringify(c).includes(agent.id));
    assert.ok(dm, "a DM with the agent exists");

    const sent = await s.api("POST", `/api/channels/${dm.id}/messages`, { cookie, headers, body: { text: "Hi, who are you?" } });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));

    let reply: Message | undefined;
    for (let i = 0; i < 150 && !(reply && reply.status !== "streaming"); i++) {
      await new Promise((r) => setTimeout(r, 200));
      const list = (await s.api("GET", `/api/channels/${dm.id}/messages`, { cookie, headers })).body as Message[];
      reply = list.find((m) => m.author.type === "agent" && m.id !== sent.body.id);
    }
    assert.ok(reply, "the agent replied");
    assert.equal(reply.status, "complete", `reply: ${JSON.stringify(reply)}`);
    assert.match(reply.text, /Hello from your agent\./);

    assert.ok(upstream.seen.length > 0, "Claude Code called the API");
    assert.ok(upstream.seen.every((r) => r.key === REAL_KEY), "the proxy injected the real key");
    assert.ok(upstream.seen.some((r) => r.model === "claude-opus-5-5"), "the default model is used");
    assert.ok(upstream.seen.some((r) => r.system.includes("OpenBot")), "the OpenBot personality is in the system prompt");
  });
});
