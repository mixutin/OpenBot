/**
 * Real Docker test, skipped unless OPENBOT_TEST_DOCKER_IMAGE names an image
 * with a user "agent" (uid 1000) and a fake `claude` that prints its args and
 * env and echoes stdin, e.g. the fixture image:
 *
 *   docker build -t openbot-test/agent-lite:latest apps/server/test/runtime/fixtures/agent-lite
 *   OPENBOT_TEST_DOCKER_IMAGE=openbot-test/agent-lite:latest npm test -w @openbot/server
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Agent } from "@openbot/shared";
import Docker from "dockerode";
import { Logger } from "../../src/lib/logger.js";
import { RunTokens } from "../../src/llm/tokens.js";
import { containerName, DockerRuntime, volumeName } from "../../src/runtime/docker.js";
import { AgentGateway } from "../../src/runtime/gateway.js";

const image = process.env.OPENBOT_TEST_DOCKER_IMAGE;

function agent(id: string): Agent {
  return {
    id,
    name: "Docker Test",
    handle: "docker-test",
    title: "",
    avatarColor: "#000",
    ownerId: "owner",
    visibility: "workspace",
    model: "m",
    effort: "medium",
    instructions: "",
    runtime: "docker",
    capabilities: { desktop: false, web: true, shell: true, phone: false },
    status: "idle",
    createdAt: "",
    updatedAt: "",
  };
}

function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve) => {
    let out = "";
    stream.on("data", (c: Buffer) => (out += c.toString()));
    stream.on("end", () => resolve(out));
  });
}

describe("DockerRuntime against a real daemon", { skip: !image && "set OPENBOT_TEST_DOCKER_IMAGE to run" }, () => {
  const log = new Logger("silent");
  const tokens = new RunTokens();
  const gateway = new AgentGateway(async (_req, res) => {
    res.writeHead(401, { "content-type": "application/json" }).end("{}");
  }, log);
  const id = `ITEST${Date.now()}`;
  const a = agent(id);
  let rt: DockerRuntime;

  before(() => {
    rt = new DockerRuntime({
      log,
      mode: "individual",
      settings: { image: image!, memoryMb: 512, cpus: 1, pidsLimit: 256, shmMb: 64 },
      tokens,
      gateway,
      serverHost: "127.0.0.1",
      serverPort: () => 7420,
      insideContainer: false,
    });
  });
  after(async () => {
    await rt.destroy(id).catch(() => undefined);
    await rt.close();
  });

  test("detects Docker and creates a hardened container", async () => {
    assert.equal(await rt.detect(true), true);
    assert.equal((await rt.info(a)).state, "missing");
    const info = await rt.ensure(a);
    assert.equal(info.state, "running");
    const c = await new Docker().getContainer(containerName(id)).inspect();
    assert.equal(c.Config.Labels["openbot.agent"], id);
    assert.deepEqual(c.HostConfig.CapDrop, ["ALL"]);
    assert.deepEqual(c.HostConfig.SecurityOpt, ["no-new-privileges"]);
    assert.equal(c.HostConfig.Privileged, false);
    assert.equal(c.HostConfig.Memory, 512 * 1024 * 1024);
    assert.equal(c.HostConfig.NetworkMode, "openbot-agents");
    assert.ok(c.Mounts.some((m) => m.Name === volumeName(id) && m.Destination === "/home/agent"));
  });

  test("launch runs claude inside with a filtered environment and stdin/stdout piping", async () => {
    const launch = await rt.launch({ agent: a, userId: "u1", runId: "r1" }, () => ["sk-real-secret-value"]);
    assert.equal(launch.cwd, "/home/agent/work");
    const proc = launch.spawn({
      command: "/host/path/claude",
      args: ["--output-format", "stream-json"],
      cwd: launch.cwd,
      env: { ...launch.env, ANTHROPIC_API_KEY: "sk-real-secret-value", PATH: "/host/bin", CLAUDE_CODE_ENTRYPOINT: "sdk-ts" },
      signal: new AbortController().signal,
    });
    const exited = new Promise<number | null>((resolve) => proc.on("exit", (code) => resolve(code)));
    const out = readAll(proc.stdout);
    proc.stdin.write("hello\n");
    proc.stdin.end();
    const text = await out;
    assert.equal(await exited, 3);
    assert.equal(proc.exitCode, 3);
    assert.match(text, /args:--output-format stream-json/);
    assert.match(text, /token:set/);
    assert.match(text, /apikey:none/);
    assert.match(text, /user:agent cwd:\/home\/agent\/work/);
    assert.match(text, /got:hello/);
    assert.match(text, /eof/);
    launch.release();
  });

  test("the container reaches the LLM proxy listener", async () => {
    const access = await rt.serverAccess();
    const port = new URL(access.llmBaseUrl).port;
    const out = await rt.exec(a, [
      "bash",
      "-c",
      `exec 3<>/dev/tcp/host.docker.internal/${port}; printf 'GET /llm/v1/models HTTP/1.0\\r\\nHost: x\\r\\n\\r\\n' >&3; head -1 <&3`,
    ]);
    assert.match(out, /^HTTP\/1\.1 401/);
  });

  test("kill stops the process inside the container", async () => {
    const launch = await rt.launch({ agent: a, userId: null, runId: "r2" }, () => []);
    const proc = launch.spawn({ command: "claude", args: [], env: {}, signal: new AbortController().signal });
    const exited = new Promise<void>((resolve) => proc.on("exit", () => resolve()));
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(proc.kill("SIGTERM"), true);
    await exited;
    assert.equal(proc.killed, true);
    const ps = await rt.exec(a, ["sh", "-c", "ls /proc | grep -c '^[0-9]' "]);
    assert.ok(Number(ps.trim()) < 10);
  });

  test("exec reports failures", async () => {
    assert.equal(await rt.exec(a, ["sh", "-c", "echo hi"]), "hi\n");
    await assert.rejects(rt.exec(a, ["sh", "-c", "echo nope >&2; exit 2"]), /exit code 2.*nope/s);
  });

  test("stop and reset", async () => {
    assert.equal((await rt.stop(a)).state, "stopped");
    assert.equal((await rt.reset(a)).state, "missing");
    await assert.rejects(new Docker().getVolume(volumeName(id)).inspect());
  });
});
