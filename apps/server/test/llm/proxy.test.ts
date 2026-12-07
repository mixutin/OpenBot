import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { register as registerLlm, RunTokens, SseReader, UsageCollector } from "../../src/llm/index.js";
import { startBareServer, type BareServer } from "../runtime/harness.js";

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A fake Anthropic API: JSON for plain requests, SSE (sent in pieces) for stream: true. */
function fakeUpstream() {
  const seen: Seen[] = [];
  let release: (() => void) | null = null;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      if (req.url!.startsWith("/v1/messages/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ input_tokens: 42 }));
      }
      const parsed = JSON.parse(body || "{}") as { stream?: boolean };
      if (!parsed.stream) {
        res.writeHead(200, { "content-type": "application/json", "request-id": "req_1" });
        return res.end(
          JSON.stringify({
            type: "message",
            model: "claude-opus-5-5",
            content: [{ type: "text", text: "hi" }],
            usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
          }),
        );
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const start = {
        type: "message_start",
        message: { type: "message", model: "claude-sonnet-5-5", usage: { input_tokens: 7, output_tokens: 1, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 } },
      };
      // Split an event across writes to check incremental parsing.
      const first = `event: message_start\ndata: ${JSON.stringify(start)}\n\n`;
      res.write(first.slice(0, 25));
      res.write(first.slice(25));
      res.write(`event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}\n\n`);
      // Hold the stream open until the test has seen the first bytes arrive.
      release = () => {
        res.write(`event: message_delta\r\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\r\n\r\n`);
        res.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
      };
    });
  });
  return {
    seen,
    release: () => release?.(),
    async listen() {
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe("LLM proxy", () => {
  const upstream = fakeUpstream();
  let s: BareServer;
  let token: string;
  const realKey = "sk-ant-real-key-0123456789";

  before(async () => {
    const base = await upstream.listen();
    s = await startBareServer({
      listen: true,
      extensions: [registerLlm],
      config: { anthropicApiKey: realKey, anthropicBaseUrl: base },
    });
    token = s.context.llm!.tokens.issue({ agentId: "agent-1", userId: "user-1", runId: "run-1" });
  });
  after(async () => {
    await s.cleanup();
    await upstream.close();
  });

  const call = (path: string, init: RequestInit = {}) => fetch(`${s.url}/llm${path}`, init);
  const json = (body: unknown, headers: Record<string, string> = {}) => ({
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...headers },
    body: JSON.stringify(body),
  });

  test("rejects missing and unknown tokens", async () => {
    const none = await call("/v1/messages", json({ model: "x" }));
    assert.equal(none.status, 401);
    assert.equal(((await none.json()) as any).error.type, "authentication_error");
    const wrong = await call("/v1/messages", json({ model: "x" }, { authorization: "Bearer nope" }));
    assert.equal(wrong.status, 401);
    assert.equal(upstream.seen.length, 0);
  });

  test("refuses endpoints Claude Code doesn't need", async () => {
    const res = await call("/v1/files", { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 404);
    const batches = await call("/v1/messages/batches", json({}, { authorization: `Bearer ${token}` }));
    assert.equal(batches.status, 404);
    assert.equal(upstream.seen.length, 0);
  });

  test("forwards JSON requests with the real key and meters usage", async () => {
    const res = await call(
      "/v1/messages?beta=true",
      json({ model: "claude-opus-5-5", messages: [] }, { authorization: `Bearer ${token}`, "anthropic-beta": "some-beta", cookie: "a=b" }),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("request-id"), "req_1");
    assert.equal(((await res.json()) as any).content[0].text, "hi");
    const req = upstream.seen.at(-1)!;
    assert.equal(req.url, "/v1/messages?beta=true");
    assert.equal(req.headers["x-api-key"], realKey);
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    assert.equal(req.headers["anthropic-version"], "2023-06-01");
    assert.equal(req.headers["anthropic-beta"], "some-beta");
    assert.deepEqual(JSON.parse(req.body), { model: "claude-opus-5-5", messages: [] });

    const row = s.context.db.get<Record<string, unknown>>("SELECT * FROM usage_daily WHERE model = 'claude-opus-5-5'");
    assert.equal(row?.agent_id, "agent-1");
    assert.equal(row?.user_id, "user-1");
    assert.equal(row?.input_tokens, 10);
    assert.equal(row?.output_tokens, 5);
    assert.equal(row?.cache_read_tokens, 100);
    assert.equal(row?.cache_write_tokens, 20);
    assert.equal(row?.requests, 1);
  });

  test("x-api-key works as the token too, and count_tokens is not metered", async () => {
    const before = s.context.db.all("SELECT * FROM usage_daily").length;
    const res = await call("/v1/messages/count_tokens", json({ model: "m" }, { "x-api-key": token }));
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as any).input_tokens, 42);
    assert.equal(upstream.seen.at(-1)!.headers["x-api-key"], realKey);
    assert.equal(s.context.db.all("SELECT * FROM usage_daily").length, before);
  });

  test("streams server-sent events as they arrive and meters them", async () => {
    const res = await call("/v1/messages", json({ model: "claude-sonnet-5-5", stream: true }, { authorization: `Bearer ${token}` }));
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type")!, /text\/event-stream/);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    // The upstream is still holding the stream open, so these bytes were streamed, not buffered.
    while (!text.includes("text_delta")) {
      const { value, done } = await reader.read();
      assert.ok(!done, "stream ended before the first events arrived");
      text += decoder.decode(value, { stream: true });
    }
    upstream.release();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    assert.ok(text.includes("message_stop"));
    // Recording happens right after the stream ends.
    await new Promise((r) => setTimeout(r, 20));
    const row = s.context.db.get<Record<string, unknown>>("SELECT * FROM usage_daily WHERE model = 'claude-sonnet-5-5'");
    assert.equal(row?.input_tokens, 7);
    assert.equal(row?.output_tokens, 12);
    assert.equal(row?.cache_read_tokens, 3);
  });

  test("revoked tokens stop working", async () => {
    const t = s.context.llm!.tokens.issue({ agentId: "a", userId: null, runId: "r" });
    s.context.llm!.tokens.revoke(t);
    const res = await call("/v1/messages", json({}, { authorization: `Bearer ${t}` }));
    assert.equal(res.status, 401);
  });

  test("without an API key it answers with a clear error", async () => {
    const t = new RunTokens();
    assert.equal(t.lookup("x"), null);
    const saved = s.context.config.anthropicApiKey;
    s.context.config.anthropicApiKey = undefined;
    try {
      const res = await call("/v1/messages", json({}, { authorization: `Bearer ${token}` }));
      assert.equal(res.status, 401);
      assert.match(((await res.json()) as any).error.message, /API key/);
    } finally {
      s.context.config.anthropicApiKey = saved;
    }
  });
});

describe("LLM proxy limits", () => {
  // An upstream that holds every request open until the test lets them go.
  const held: http.ServerResponse[] = [];
  const upstream = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.headers["x-hold"]) return void held.push(res);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "message", model: "claude-opus-5-5", usage: { input_tokens: 1000, output_tokens: 1000 } }));
    });
  });
  let s: BareServer;

  before(async () => {
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    s = await startBareServer({
      listen: true,
      extensions: [registerLlm],
      config: { anthropicApiKey: "sk-ant-real", anthropicBaseUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}` },
    });
  });
  after(async () => {
    for (const res of held.splice(0)) res.destroy();
    await s.cleanup();
    await new Promise<void>((r) => upstream.close(() => r()));
  });

  const send = (token: string, hold = false) =>
    fetch(`${s.url}/llm/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(hold ? { "x-hold": "1" } : {}) },
      body: JSON.stringify({ model: "claude-opus-5-5", stream: false }),
    });

  test("one run can't hold more than a few upstream requests at once", async () => {
    const tokens = s.context.llm!.tokens;
    const greedy = tokens.issue({ agentId: "greedy", userId: null, runId: "greedy-run" });
    const pending = Array.from({ length: 8 }, () => send(greedy, true));
    for (let i = 0; i < 100 && held.length < 8; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(held.length, 8);
    const refused = await send(greedy);
    assert.equal(refused.status, 429);
    assert.equal(((await refused.json()) as any).error.type, "rate_limit_error");

    const other = tokens.issue({ agentId: "polite", userId: null, runId: "polite-run" });
    assert.equal((await send(other)).status, 200, "other agents are not affected");

    for (const res of held.splice(0)) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    }
    await Promise.all(pending);
    assert.equal((await send(greedy)).status, 200, "the slots are freed when requests finish");
  });

  test("a run that spent its budget is refused, whatever the agent does with its token", async () => {
    s.context.settings.setValue("agentMaxBudgetUsd", 0.01);
    try {
      const t = s.context.llm!.tokens.issue({ agentId: "spender", userId: null, runId: "spend-run" });
      assert.equal((await send(t)).status, 200);
      assert.ok(s.context.llm!.proxy.spentBy("spend-run") > 0.01);
      const refused = await send(t);
      assert.equal(refused.status, 403);
      assert.match(((await refused.json()) as any).error.message, /spending limit/);
      const fresh = s.context.llm!.tokens.issue({ agentId: "spender", userId: null, runId: "next-run" });
      assert.equal((await send(fresh)).status, 200, "the limit is per run");
    } finally {
      s.context.settings.setValue("agentMaxBudgetUsd", null);
    }
  });
});

describe("usage parsing", () => {
  test("SSE reader handles split lines, CRLF and multi-line data", () => {
    const events: string[] = [];
    const r = new SseReader((d) => events.push(d));
    r.push("data: a");
    r.push("bc\r\ndata: d\r\n");
    r.push("\r\n: comment\n\nevent: x\ndata: 1\n");
    r.end();
    assert.deepEqual(events, ["abc\nd", "1"]);
  });

  test("tokens expire", () => {
    let now = 1000;
    const t = new RunTokens(50, () => now);
    const token = t.issue({ agentId: "a", userId: null, runId: "r" });
    assert.equal(t.lookup(token)?.agentId, "a");
    now += 51;
    assert.equal(t.lookup(token), null);
  });

  test("collector keeps the latest totals", () => {
    const c = new UsageCollector();
    assert.equal(c.result(), null);
    c.applyEvent(JSON.stringify({ type: "message_start", message: { model: "m", usage: { input_tokens: 5, output_tokens: 1 } } }));
    c.applyEvent(JSON.stringify({ type: "message_delta", usage: { output_tokens: 9 } }));
    c.applyEvent("not json");
    assert.deepEqual(c.result(), { model: "m", inputTokens: 5, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });
});
