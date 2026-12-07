/**
 * End to end through the real Agent SDK and Claude Code, against a fake
 * Anthropic API. Skipped by default (needs the Claude Code binary):
 *
 *   OPENBOT_TEST_E2E=1 npm test -w @openbot/server
 *   # also run it in a container (an image with user "agent" and claude on PATH):
 *   OPENBOT_TEST_E2E=1 OPENBOT_TEST_DOCKER_CLAUDE_IMAGE=<image> npm test -w @openbot/server
 */
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, test } from "node:test";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Agent } from "@openbot/shared";
import { register } from "../../src/runtime/index.js";
import { startBareServer, type BareServer } from "./harness.js";

const enabled = process.env.OPENBOT_TEST_E2E === "1";
const dockerImage = process.env.OPENBOT_TEST_DOCKER_CLAUDE_IMAGE;
const REAL_KEY = "sk-ant-e2e-real-key-0123456789";

/** Answers every Messages request with a streamed "pong". */
function fakeAnthropic() {
  const keys: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      keys.push(String(req.headers["x-api-key"]));
      const model = (JSON.parse(body || "{}") as { model?: string }).model ?? "claude-opus-5-5";
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", {
        message: { id: "msg_1", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 11, output_tokens: 1 } },
      });
      ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
      ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: "pong" } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } });
      ev("message_stop", {});
      res.end();
    });
  });
  return { server, keys };
}

describe("Claude Code through the runtimes and the LLM proxy", { skip: !enabled && "set OPENBOT_TEST_E2E=1 to run" }, () => {
  const upstream = fakeAnthropic();
  let s: BareServer;
  let ownerId: string;

  before(async () => {
    await new Promise<void>((r) => upstream.server.listen(0, "127.0.0.1", r));
    if (dockerImage) process.env.OPENBOT_RUNTIME_IMAGE = dockerImage;
    s = await startBareServer({
      mode: "individual",
      listen: true,
      extensions: [register],
      config: { anthropicApiKey: REAL_KEY, anthropicBaseUrl: `http://127.0.0.1:${(upstream.server.address() as AddressInfo).port}` },
    });
    ownerId = (await s.addUser({ role: "owner" })).id;
  });
  after(async () => {
    await s.cleanup();
    upstream.server.close();
  });

  async function ask(agent: Agent): Promise<string> {
    const launch = await s.context.runtimes.launch({ agent, userId: ownerId, runId: `run-${agent.id}` });
    try {
      let result = "";
      for await (const m of query({
        prompt: "Say pong.",
        options: {
          spawnClaudeCodeProcess: launch.spawn,
          pathToClaudeCodeExecutable: launch.executable,
          cwd: launch.cwd,
          env: launch.env,
          sandbox: launch.sandbox,
          model: "claude-opus-5-5",
          maxTurns: 1,
          settingSources: [],
          persistSession: false,
        },
      })) {
        if (m.type === "result" && m.subtype === "success") result = m.result;
      }
      return result;
    } finally {
      launch.release();
    }
  }

  test("local full-access agent", async () => {
    const agent = s.context.agents.create({ name: "Local E2E", ownerId, runtime: "local", capabilities: { fullAccess: true } });
    assert.equal(await ask(agent), "pong");
    assert.ok(upstream.keys.length > 0 && upstream.keys.every((k) => k === REAL_KEY));
    const row = s.context.db.get<{ requests: number }>("SELECT requests FROM usage_daily WHERE agent_id = ?", agent.id);
    assert.ok(row && row.requests >= 1);
  });

  test("Docker agent", { skip: !dockerImage && "set OPENBOT_TEST_DOCKER_CLAUDE_IMAGE to run" }, async () => {
    const agent = s.context.agents.create({ name: "Docker E2E", ownerId, runtime: "docker", capabilities: { desktop: false } });
    try {
      assert.equal(await ask(agent), "pong");
    } finally {
      await s.context.runtimes.destroy(agent.id);
    }
  });
});
