import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { SESSION_COOKIE } from "../../src/auth/sessions.js";
import { register as registerRuntime } from "../../src/runtime/index.js";
import { startBareServer, type BareServer } from "./harness.js";

const PASSWORD = "correct horse battery staple";

function hasCurl(): boolean {
  try {
    execFileSync("curl", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("runtime module in individual mode", () => {
  let s: BareServer;
  let owner: { id: string; cookie: string };
  let other: { id: string; cookie: string };

  before(async () => {
    s = await startBareServer({ mode: "individual", listen: true, extensions: [registerRuntime] });
    owner = await s.addUser({ role: "owner" });
    other = await s.addUser();
  });
  after(() => s.cleanup());

  test("registers the runtime manager and the LLM proxy", () => {
    assert.ok(s.context.runtimes);
    assert.ok(s.context.llm);
    assert.equal(typeof s.context.runtimes.dockerAvailable(), "boolean");
  });

  test("sudo password: stored encrypted, never returned, removable", async () => {
    assert.deepEqual((await s.api("GET", "/api/me/sudo", { cookie: owner.cookie })).body, { set: false, policy: "ask", updatedAt: null });
    assert.equal((await s.api("GET", "/api/me/sudo")).status, 401);
    assert.equal((await s.api("PUT", "/api/me/sudo", { cookie: owner.cookie, body: { policy: "ask" } })).status, 400);
    assert.equal((await s.api("PUT", "/api/me/sudo", { cookie: owner.cookie, body: { password: PASSWORD, policy: "sometimes" } })).status, 400);

    const put = await s.api("PUT", "/api/me/sudo", { cookie: owner.cookie, body: { password: PASSWORD, policy: "auto" } });
    assert.equal(put.status, 200);
    assert.equal(put.body.set, true);
    assert.equal(put.body.policy, "auto");
    assert.ok(!JSON.stringify(put.body).includes(PASSWORD));
    const raw = JSON.stringify(s.context.db.all("SELECT * FROM user_secrets"));
    assert.ok(raw.includes('"kind":"sudo"'));
    assert.ok(!raw.includes(PASSWORD));

    // Policy change keeps the password.
    const policy = await s.api("PUT", "/api/me/sudo", { cookie: owner.cookie, body: { policy: "ask" } });
    assert.equal(policy.body.policy, "ask");
    assert.equal(s.context.runtime!.sudo.reveal(owner.id)?.password, PASSWORD);

    assert.deepEqual((await s.api("GET", "/api/me/sudo", { cookie: other.cookie })).body.set, false);
    assert.equal((await s.api("DELETE", "/api/me/sudo", { cookie: owner.cookie })).status, 200);
    assert.equal((await s.api("GET", "/api/me/sudo", { cookie: owner.cookie })).body.set, false);
  });

  test("askpass releases the password only to sudo-enabled runs, after approval when asked", async () => {
    const ctx = s.context;
    const sudoAgent = ctx.agents.create({ name: "Root Helper", ownerId: owner.id, runtime: "local", capabilities: { fullAccess: true, sudo: true } });
    const plainAgent = ctx.agents.create({ name: "Plain Helper", ownerId: owner.id, runtime: "local", capabilities: { fullAccess: true } });
    const tokens = ctx.llm!.tokens;
    const ask = (token?: string) =>
      s.api("POST", "/api/internal/sudo/askpass", { headers: token ? { authorization: `Bearer ${token}` } : {} });

    assert.equal((await ask()).status, 401);
    assert.equal((await ask("bogus")).status, 401);
    const plainToken = tokens.issue({ agentId: plainAgent.id, userId: owner.id, runId: "r1" });
    assert.equal((await ask(plainToken)).status, 403);

    const token = tokens.issue({ agentId: sudoAgent.id, userId: owner.id, runId: "r2" });
    assert.equal((await ask(token)).status, 404, "no password stored yet");

    ctx.runtime!.sudo.set(owner.id, { password: PASSWORD, policy: "auto" });
    const auto = await ask(token);
    assert.equal(auto.status, 200);
    assert.equal(auto.body, `${PASSWORD}\n`);
    assert.match(String(auto.headers["content-type"]), /text\/plain/);

    ctx.runtime!.sudo.set(owner.id, { policy: "ask" });
    assert.equal((await ask(token)).status, 503, "no approval service loaded");

    const requests: unknown[] = [];
    let answer: "approved" | "denied" = "denied";
    (ctx as unknown as { approvals: unknown }).approvals = {
      request: async (req: unknown) => {
        requests.push(req);
        return answer;
      },
    };
    assert.equal((await ask(token)).status, 403);
    answer = "approved";
    const approved = await ask(token);
    assert.equal(approved.body, `${PASSWORD}\n`);
    assert.equal(requests.length, 2);
    const req = requests[0] as { agentId: string; userId: string; runId: string; kind: string; title: string };
    assert.equal(req.agentId, sudoAgent.id);
    assert.equal(req.userId, owner.id);
    assert.equal(req.runId, "r2");
    assert.equal(req.kind, "sudo");
    assert.ok(!JSON.stringify(requests).includes(PASSWORD));

    // Outside chats and phone calls run with no person: the owner's password is never released.
    ctx.runtime!.sudo.set(owner.id, { policy: "auto" });
    const outside = tokens.issue({ agentId: sudoAgent.id, userId: null, runId: "r3" });
    const refused = await ask(outside);
    assert.equal(refused.status, 403);
    assert.ok(!String(refused.body?.error?.message ?? refused.body).includes(PASSWORD));
    assert.match(String((requests[0] as { detail: string }).detail), /can't tell/);

    tokens.revoke(token);
    assert.equal((await ask(token)).status, 401);
  });

  test("the askpass helper is a private script that keeps the token off the command line", () => {
    const file = path.join(s.dataDir, "bin", "openbot-askpass");
    assert.equal(fs.existsSync(file), false, "written lazily");
    const launchPath = (s.context.runtime!.manager.local as unknown as { opts: { askpassPath: () => string } }).opts.askpassPath();
    assert.equal(launchPath, file);
    const script = fs.readFileSync(file, "utf8");
    assert.match(script, /--config -/);
    assert.match(script, /OPENBOT_SUDO_TOKEN/);
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o700);
  });

  test("sudo -A's helper fetches the password from the server", { skip: process.platform === "win32" || !hasCurl() }, async () => {
    const ctx = s.context;
    const agent = ctx.agents.create({ name: "Askpass Agent", ownerId: owner.id, runtime: "local", capabilities: { fullAccess: true, sudo: true } });
    ctx.runtime!.sudo.set(owner.id, { password: PASSWORD, policy: "auto" });
    const token = ctx.llm!.tokens.issue({ agentId: agent.id, userId: owner.id, runId: "r9" });
    const helper = path.join(s.dataDir, "bin", "openbot-askpass");
    const run = (env: Record<string, string>) =>
      new Promise<{ code: number | null; stdout: string }>((resolve) => {
        execFile(helper, ["[sudo] password:"], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } }, (err, stdout) =>
          resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, stdout }),
        );
      });
    const url = `http://127.0.0.1:${ctx.port}/api/internal/sudo/askpass`;
    assert.deepEqual(await run({ OPENBOT_SUDO_URL: url, OPENBOT_SUDO_TOKEN: token }), { code: 0, stdout: `${PASSWORD}\n` });
    const bad = await run({ OPENBOT_SUDO_URL: url, OPENBOT_SUDO_TOKEN: "wrong" });
    assert.notEqual(bad.code, 0);
    assert.equal(bad.stdout, "");
    ctx.llm!.tokens.revoke(token);
  });

  describe("desktop relay", () => {
    let vnc: WebSocketServer;
    let vncPort = 0;
    const received: string[] = [];

    before(async () => {
      vnc = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      vnc.on("connection", (ws, req) => {
        received.push(`connect ${req.url}`);
        received.push(`auth ${req.headers.authorization ?? "none"}`);
        ws.send(Buffer.from("RFB 003.008\n"));
        ws.on("message", (data) => {
          received.push(data.toString());
          ws.send(Buffer.concat([Buffer.from("echo:"), data as Buffer]));
        });
      });
      await new Promise<void>((r) => vnc.once("listening", () => r()));
      vncPort = (vnc.address() as AddressInfo).port;
      s.context.runtime!.manager.desktopTarget = async () => ({ host: "127.0.0.1", port: vncPort, headers: { authorization: "Basic b3BlbmJvdDpwdw==" } });
    });
    after(() => new Promise<void>((r) => vnc.close(() => r())));

    const connect = (agentId: string, cookie?: string, origin?: string) =>
      new WebSocket(`ws://127.0.0.1:${s.context.port}/api/agents/${agentId}/desktop`, {
        headers: { ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), ...(origin ? { origin } : {}) },
      });
    const rejected = (ws: WebSocket) =>
      new Promise<number>((resolve) => {
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        ws.on("open", () => resolve(101));
      });

    test("relays the noVNC stream both ways for people who can see the agent", async () => {
      const agent = s.context.agents.create({ name: "Desk", ownerId: owner.id, runtime: "docker", capabilities: { desktop: true } });
      const ws = connect(agent.id, owner.cookie, `http://127.0.0.1:${s.context.port}`);
      const messages: string[] = [];
      const gotTwo = new Promise<void>((resolve) =>
        ws.on("message", (d) => {
          messages.push(d.toString());
          if (messages.length === 2) resolve();
        }),
      );
      await new Promise<void>((r) => ws.on("open", () => r()));
      ws.send(Buffer.from("RFB 003.008\n"));
      await gotTwo;
      assert.deepEqual(messages, ["RFB 003.008\n", "echo:RFB 003.008\n"]);
      assert.ok(received.includes("connect /websockify"));
      assert.ok(received.includes("auth Basic b3BlbmJvdDpwdw=="), "the relay sends the agent's desktop password upstream");
      ws.close();
    });

    test("refuses signed-out people, other origins and agents they can't see", async () => {
      const privateAgent = s.context.agents.create({ name: "Secret Desk", ownerId: owner.id, visibility: "private", runtime: "docker", capabilities: { desktop: true } });
      assert.equal(await rejected(connect(privateAgent.id)), 401);
      assert.equal(await rejected(connect(privateAgent.id, other.cookie)), 404);
      assert.equal(await rejected(connect(privateAgent.id, owner.cookie, "http://evil.example")), 403);
    });

    test("closes with a reason when the desktop isn't running", async () => {
      const agent = s.context.agents.create({ name: "No Desk", ownerId: owner.id, runtime: "local" });
      const saved = s.context.runtime!.manager.desktopTarget;
      s.context.runtime!.manager.desktopTarget = async () => null;
      try {
        const ws = connect(agent.id, owner.cookie);
        const [code, reason] = await new Promise<[number, string]>((resolve) => ws.on("close", (c, r) => resolve([c, r.toString()])));
        assert.equal(code, 4404);
        assert.match(reason, /isn't running/);
      } finally {
        s.context.runtime!.manager.desktopTarget = saved;
      }
    });
  });
});

describe("runtime module in enterprise mode", () => {
  let s: BareServer;
  before(async () => {
    s = await startBareServer({ mode: "enterprise", extensions: [registerRuntime] });
  });
  after(() => s.cleanup());

  test("sudo isn't offered", async () => {
    const user = await s.addUser({ role: "owner" });
    assert.equal((await s.api("GET", "/api/me/sudo", { cookie: user.cookie })).status, 404);
    assert.equal((await s.api("PUT", "/api/me/sudo", { cookie: user.cookie, body: { password: "x", policy: "auto" } })).status, 404);
    assert.equal((await s.api("POST", "/api/internal/sudo/askpass")).status, 404);
  });

  test("full-access agents report an error state", async () => {
    const user = await s.addUser({ role: "owner" });
    const agent = s.context.agents.create({ name: "Full", ownerId: user.id, runtime: "local", capabilities: { fullAccess: true } });
    const info = await s.context.runtimes.info(agent);
    assert.equal(info.state, "error");
    await assert.rejects(s.context.runtimes.launch({ agent, userId: user.id, runId: "r" }), /individual mode/);
  });
});
