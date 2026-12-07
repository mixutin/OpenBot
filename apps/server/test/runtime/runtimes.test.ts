import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, before, describe, test } from "node:test";
import type { Agent, AgentCapabilities } from "@openbot/shared";
import type Docker from "dockerode";
import { Logger } from "../../src/lib/logger.js";
import { RunTokens } from "../../src/llm/tokens.js";
import { DockerRuntime } from "../../src/runtime/docker.js";
import { claudeArgs, containerProcessEnv, localProcessEnv } from "../../src/runtime/env.js";
import { AgentGateway } from "../../src/runtime/gateway.js";
import { DOCKER_UNAVAILABLE } from "../../src/runtime/info.js";
import { LocalRuntime } from "../../src/runtime/local.js";
import { Runtimes } from "../../src/runtime/manager.js";

const log = new Logger("silent");
const REAL_KEY = "sk-ant-real-key-abcdef123456";

function agent(over: Partial<Agent> & { caps?: Partial<AgentCapabilities> } = {}): Agent {
  const { caps, ...rest } = over;
  return {
    id: "AGENT1",
    name: "Ada",
    handle: "ada",
    title: "",
    avatarColor: "#000",
    ownerId: "OWNER",
    visibility: "workspace",
    model: "m",
    effort: "medium",
    instructions: "",
    runtime: "local",
    capabilities: { desktop: false, web: true, shell: true, phone: false, ...caps },
    status: "idle",
    createdAt: "",
    updatedAt: "",
    ...rest,
  };
}

describe("environment filtering", () => {
  test("container env keeps only safe SDK variables, never keys or host paths", () => {
    const env = containerProcessEnv(
      {
        ANTHROPIC_API_KEY: REAL_KEY,
        CLAUDE_CODE_OAUTH_TOKEN: "oauth",
        PATH: "/host/bin",
        HOME: "/home/me",
        CLAUDE_CONFIG_DIR: "/home/me/.claude",
        CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
        CLAUDE_AGENT_SDK_VERSION: "0.3.337",
        MAX_THINKING_TOKENS: "1000",
        DEBUG_LEAK: REAL_KEY,
        CLAUDE_CODE_DISABLE_SOMETHING: `x${REAL_KEY}`,
      },
      { ANTHROPIC_BASE_URL: "http://proxy/llm", ANTHROPIC_AUTH_TOKEN: "run-token" },
      [REAL_KEY],
    );
    assert.deepEqual(env, {
      CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
      CLAUDE_AGENT_SDK_VERSION: "0.3.337",
      MAX_THINKING_TOKENS: "1000",
      ANTHROPIC_BASE_URL: "http://proxy/llm",
      ANTHROPIC_AUTH_TOKEN: "run-token",
    });
  });

  test("local env keeps the host environment minus credentials, launch values win", () => {
    const env = localProcessEnv(
      { PATH: "/usr/bin", ANTHROPIC_API_KEY: REAL_KEY, ANTHROPIC_BASE_URL: "https://api.anthropic.com", OPENBOT_DATA_DIR: "/d", OTHER: REAL_KEY, HOME: "/h" },
      { ANTHROPIC_BASE_URL: "http://127.0.0.1:1/llm", ANTHROPIC_AUTH_TOKEN: "t" },
      [REAL_KEY],
      { LANG: "C", ANTHROPIC_API_KEY: REAL_KEY, PATH: "/base/bin" },
    );
    assert.deepEqual(env, { LANG: "C", PATH: "/usr/bin", HOME: "/h", ANTHROPIC_BASE_URL: "http://127.0.0.1:1/llm", ANTHROPIC_AUTH_TOKEN: "t" });
  });

  test("a leading JS entry point is dropped from the CLI args", () => {
    assert.deepEqual(claudeArgs(["/x/cli.js", "--verbose"]), ["--verbose"]);
    assert.deepEqual(claudeArgs(["--verbose"]), ["--verbose"]);
  });
});

/** A child process stand-in that records how it was spawned. */
function fakeSpawn() {
  const calls: { file: string; args: string[]; opts: { cwd?: string; env?: Record<string, string> } }[] = [];
  const spawn = ((file: string, args: string[], opts: { cwd?: string; env?: Record<string, string> }) => {
    calls.push({ file, args, opts });
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      killed: false,
      exitCode: null,
      kill: () => true,
    });
    setImmediate(() => {
      child.stdout.end("out\n");
      child.emit("exit", 0, null);
    });
    return child;
  }) as unknown as typeof import("node:child_process").spawn;
  return { calls, spawn };
}

describe("LocalRuntime", () => {
  let dataDir: string;
  const tokens = new RunTokens();
  before(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-local-"));
  });
  after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  function local(over: { mode?: "individual" | "enterprise"; platform?: NodeJS.Platform; sudo?: boolean } = {}) {
    const spawn = fakeSpawn();
    const rt = new LocalRuntime({
      dataDir,
      mode: over.mode ?? "individual",
      log,
      tokens,
      resolver: { resolve: async () => ({ path: "/opt/claude/claude", source: "env" as const }) },
      serverPort: () => 7777,
      sudoAvailable: () => over.sudo ?? false,
      askpassPath: () => path.join(dataDir, "bin", "openbot-askpass"),
      platform: over.platform ?? "linux",
      homeDir: "/home/me",
      spawn: spawn.spawn,
    });
    return { rt, spawn };
  }

  test("sandboxed launch: proxy URL, per-run token, sandbox limited to the agent's folder", async () => {
    const { rt, spawn } = local();
    const a = agent();
    const launch = await rt.launch({ agent: a, userId: "U1", runId: "R1" }, () => [REAL_KEY]);
    const work = path.join(dataDir, "agents", "AGENT1", "work");
    assert.equal(launch.cwd, work);
    assert.equal(launch.executable, "/opt/claude/claude");
    assert.ok(fs.existsSync(work));
    assert.equal(launch.env.ANTHROPIC_BASE_URL, "http://127.0.0.1:7777/llm");
    assert.deepEqual(tokens.lookup(launch.env.ANTHROPIC_AUTH_TOKEN), { agentId: "AGENT1", userId: "U1", runId: "R1" });
    assert.equal(launch.env.SUDO_ASKPASS, undefined);
    const sandbox = launch.sandbox as {
      enabled: boolean;
      failIfUnavailable: boolean;
      filesystem: { allowWrite: string[]; denyRead: string[]; allowRead: string[] };
    };
    assert.equal(sandbox.enabled, true);
    assert.equal(sandbox.failIfUnavailable, true);
    assert.deepEqual(sandbox.filesystem.allowWrite, [work]);
    // The whole home folder is closed (browser and app profiles, config files, credentials);
    // only the agent's folder and toolchain folders are re-opened.
    assert.ok(sandbox.filesystem.denyRead.includes(dataDir));
    assert.ok(sandbox.filesystem.denyRead.includes("/home/me"));
    assert.equal(sandbox.filesystem.allowRead[0], work);
    assert.ok(sandbox.filesystem.allowRead.includes(path.join("/home/me", ".cargo")));
    for (const p of sandbox.filesystem.allowRead.slice(1)) {
      assert.ok(!/\.config|\.mozilla|\.ssh|Library|\.local[\\/]share/.test(p), p);
      assert.ok(!dataDir.startsWith(p + path.sep), `${p} would re-open OpenBot's data`);
    }
    assert.match(launch.describe, /sandbox/);

    launch.spawn({
      command: "/whatever",
      args: ["--print"],
      env: { PATH: "/usr/bin", ANTHROPIC_API_KEY: REAL_KEY, GITHUB_TOKEN: "ghp_secret", CLAUDE_CODE_ENTRYPOINT: "sdk-ts" },
      signal: new AbortController().signal,
    });
    const call = spawn.calls[0]!;
    assert.equal(call.file, "/opt/claude/claude");
    assert.deepEqual(call.args, ["--print"]);
    assert.equal(call.opts.env!.ANTHROPIC_API_KEY, undefined);
    assert.equal(call.opts.env!.GITHUB_TOKEN, undefined, "sandboxed agents only get basic variables");
    assert.equal(call.opts.env!.CLAUDE_CODE_ENTRYPOINT, "sdk-ts");
    assert.equal(call.opts.env!.PATH, "/usr/bin");
    assert.equal(call.opts.env!.ANTHROPIC_AUTH_TOKEN, launch.env.ANTHROPIC_AUTH_TOKEN);
    assert.ok(!JSON.stringify(call.opts.env).includes(REAL_KEY));

    launch.release();
    assert.equal(tokens.lookup(launch.env.ANTHROPIC_AUTH_TOKEN), null);
  });

  test("full access is refused in enterprise mode, sandboxed runs are refused on Windows", async () => {
    const full = agent({ caps: { fullAccess: true } });
    const enterprise = local({ mode: "enterprise" }).rt;
    assert.equal((await enterprise.info(full)).state, "error");
    await assert.rejects(enterprise.launch({ agent: full, userId: null, runId: "r" }, () => []), /individual mode/);
    assert.equal((await enterprise.info(agent())).state !== "error", true);

    const windows = local({ platform: "win32" }).rt;
    const info = await windows.info(agent());
    assert.equal(info.state, "error");
    assert.match(info.detail!, /Docker/);
    await assert.rejects(windows.launch({ agent: agent(), userId: null, runId: "r" }, () => []), /Windows has no sandbox/);
    assert.equal((await windows.info(full)).state !== "error", true);
  });

  test("full access with sudo: askpass helper env, no sandbox, sudo -A in the description", async () => {
    const { rt } = local({ sudo: true });
    const launch = await rt.launch({ agent: agent({ caps: { fullAccess: true, sudo: true } }), userId: "U1", runId: "R2" }, () => []);
    assert.equal(launch.sandbox, undefined);
    assert.equal(launch.env.SUDO_ASKPASS, path.join(dataDir, "bin", "openbot-askpass"));
    assert.equal(launch.env.OPENBOT_SUDO_URL, "http://127.0.0.1:7777/api/internal/sudo/askpass");
    assert.equal(launch.env.OPENBOT_SUDO_TOKEN, launch.env.ANTHROPIC_AUTH_TOKEN);
    assert.match(launch.describe, /sudo -A/);
    assert.ok(!Object.values(launch.env).some((v) => /password/i.test(v)));

    for (const req of [
      { userId: null, runId: "R4" },
      { userId: "U1", runId: "R5", surface: "external" as const },
    ]) {
      const outside = await rt.launch({ agent: agent({ caps: { fullAccess: true, sudo: true } }), ...req }, () => []);
      assert.equal(outside.env.SUDO_ASKPASS, undefined, "no sudo for outside chats and phone calls");
      assert.equal(outside.env.OPENBOT_SUDO_TOKEN, undefined);
      assert.match(outside.describe, /isn't available in outside chats/);
    }

    const noPassword = await local({ sudo: false }).rt.launch({ agent: agent({ caps: { fullAccess: true, sudo: true } }), userId: "U1", runId: "R3" }, () => []);
    assert.equal(noPassword.env.SUDO_ASKPASS, undefined);
    assert.match(noPassword.describe, /hasn't stored a sudo password/);
  });

  test("reset removes the folder; exec runs in it", async () => {
    const { rt, spawn } = local();
    const a = agent({ id: "AGENT2" });
    assert.equal(await rt.exec(a, ["echo", "hi"]), "out\n");
    assert.equal(spawn.calls[0]!.opts.cwd, path.join(dataDir, "agents", "AGENT2", "work"));
    assert.equal((await rt.info(a)).state, "running");
    assert.equal((await rt.reset(a)).state, "missing");
    assert.equal(fs.existsSync(path.join(dataDir, "agents", "AGENT2")), false);
  });
});

/** Just enough of dockerode for DockerRuntime's container lifecycle. */
function fakeDocker() {
  const containers = new Map<string, { opts: Docker.ContainerCreateOptions; running: boolean }>();
  const volumes = new Set<string>();
  const notFound = () => Object.assign(new Error("no such object"), { statusCode: 404 });
  let network: Record<string, unknown> | null = null;
  const docker = {
    ping: async () => "OK",
    info: async () => ({ OperatingSystem: "Ubuntu 24.04" }),
    getNetwork: () => ({
      inspect: async () => {
        if (!network) throw notFound();
        return { IPAM: { Config: [{ Gateway: "127.0.0.1" }] }, Options: network.Options };
      },
      connect: async () => undefined,
    }),
    createNetwork: async (opts: Record<string, unknown>) => {
      network = opts;
    },
    getImage: () => ({ inspect: async () => ({}) }),
    createVolume: async ({ Name }: { Name: string }) => volumes.add(Name),
    getVolume: (name: string) => ({
      remove: async () => {
        if (!volumes.delete(name)) throw notFound();
      },
    }),
    createContainer: async (opts: Docker.ContainerCreateOptions) => {
      containers.set(opts.name!, { opts, running: false });
    },
    getContainer: (name: string) => ({
      inspect: async () => {
        const c = containers.get(name);
        if (!c) throw notFound();
        return {
          Id: name,
          Config: { Labels: c.opts.Labels },
          State: { Running: c.running, Paused: false, Restarting: false, Status: c.running ? "running" : "exited", Error: "" },
          NetworkSettings: { Ports: { "6080/tcp": [{ HostIp: "127.0.0.1", HostPort: "49999" }] }, Networks: {} },
        };
      },
      start: async () => {
        containers.get(name)!.running = true;
      },
      stop: async () => {
        containers.get(name)!.running = false;
      },
      remove: async () => {
        if (!containers.delete(name)) throw notFound();
      },
    }),
    modem: { demuxStream: () => undefined, followProgress: () => undefined },
  };
  return { docker: docker as unknown as Docker, containers, volumes, network: () => network };
}

describe("DockerRuntime", () => {
  const tokens = new RunTokens();

  test("without Docker: an error state and a clear launch error", async () => {
    let availability: boolean | undefined;
    const rt = new DockerRuntime({
      log,
      mode: "individual",
      settings: { image: "img", memoryMb: 1024, cpus: 1, pidsLimit: 100, shmMb: 64 },
      tokens,
      gateway: new AgentGateway(async () => undefined, log),
      serverHost: "127.0.0.1",
      serverPort: () => 1234,
      connect: async () => null,
      onAvailability: (v) => (availability = v),
    });
    assert.equal(await rt.detect(true), false);
    assert.equal(availability, false);
    const a = agent({ runtime: "docker" });
    const info = await rt.info(a);
    assert.equal(info.state, "error");
    assert.equal(info.detail, DOCKER_UNAVAILABLE);
    await assert.rejects(rt.launch({ agent: a, userId: null, runId: "r" }, () => []), /Docker isn't running/);
    await rt.close();
  });

  test("creates a hardened container with a loopback-only desktop and the desktop MCP server", async () => {
    const fake = fakeDocker();
    const gateway = new AgentGateway(async () => undefined, log);
    const rt = new DockerRuntime({
      log,
      mode: "individual",
      settings: { image: "openbot/agent-runtime:latest", memoryMb: 2048, cpus: 1.5, pidsLimit: 512, shmMb: 256 },
      tokens,
      gateway,
      serverHost: "127.0.0.1",
      serverPort: () => 1234,
      connect: async () => fake.docker,
      insideContainer: false,
      platform: "linux",
      desktopPassword: (id) => `pw-${id}`,
    });
    const a = agent({ runtime: "docker", caps: { desktop: true } });
    assert.equal((await rt.info(a)).state, "missing");
    const info = await rt.ensure(a);
    assert.deepEqual(info, { kind: "docker", state: "running", desktop: true });

    const created = fake.containers.get("openbot-agent-agent1")!.opts;
    const hc = created.HostConfig!;
    assert.equal(created.Image, "openbot/agent-runtime:latest");
    assert.equal(created.Labels!["openbot.agent"], "AGENT1");
    assert.deepEqual(hc.CapDrop, ["ALL"]);
    assert.deepEqual(hc.SecurityOpt, ["no-new-privileges"]);
    assert.equal(hc.Privileged, false);
    assert.equal(hc.Memory, 2048 * 1024 * 1024);
    assert.equal(hc.NanoCpus, 1.5e9);
    assert.equal(hc.PidsLimit, 512);
    assert.equal(hc.NetworkMode, "openbot-agents");
    assert.deepEqual(hc.PortBindings, { "6080/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }] });
    assert.deepEqual(hc.Mounts, [{ Type: "volume", Source: "openbot-agent-agent1-home", Target: "/home/agent" }]);
    assert.equal(hc.Binds, undefined);
    // Loopback server on native Linux: a gateway listener on the network's gateway address.
    assert.deepEqual(hc.ExtraHosts, ["host.docker.internal:127.0.0.1"]);
    assert.ok(fake.volumes.has("openbot-agent-agent1-home"));

    // Agents can't reach each other's containers, and the desktop needs the agent's own password.
    assert.deepEqual(fake.network()!.Options, { "com.docker.network.bridge.enable_icc": "false" });
    assert.ok(created.Env!.includes("NOVNC_PASSWORD=pw-AGENT1"));
    assert.deepEqual(await rt.desktopTarget(a), {
      host: "127.0.0.1",
      port: 49999,
      headers: { authorization: `Basic ${Buffer.from("openbot:pw-AGENT1").toString("base64")}` },
    });

    const launch = await rt.launch({ agent: a, userId: "U", runId: "R" }, () => []);
    assert.equal(launch.executable, "claude");
    assert.equal(launch.cwd, "/home/agent/work");
    assert.match(launch.env.ANTHROPIC_BASE_URL!, /^http:\/\/host\.docker\.internal:\d+\/llm$/);
    assert.equal(launch.env.DISPLAY, ":1");
    assert.deepEqual(launch.mcpServers, { desktop: { type: "stdio", command: "node", args: ["/opt/openbot/desktop-mcp.js"], env: { DISPLAY: ":1" } } });
    assert.match(launch.describe, /1280x800/);
    launch.release();

    // Turning the desktop off recreates the container without a published port; the volume stays.
    const noDesktop = agent({ runtime: "docker", caps: { desktop: false } });
    await rt.ensure(noDesktop);
    assert.deepEqual(fake.containers.get("openbot-agent-agent1")!.opts.HostConfig!.PortBindings, {});
    assert.ok(!fake.containers.get("openbot-agent-agent1")!.opts.Env!.some((e) => e.startsWith("NOVNC_PASSWORD=")));
    assert.equal(await rt.desktopTarget(noDesktop), null);

    assert.equal((await rt.stop(noDesktop)).state, "stopped");
    assert.equal((await rt.reset(noDesktop)).state, "missing");
    assert.equal(fake.containers.size, 0);
    assert.equal(fake.volumes.size, 0);
    await rt.close();
  });

  test("a server on all interfaces is reached through host-gateway on its own port", async () => {
    const fake = fakeDocker();
    const rt = new DockerRuntime({
      log,
      mode: "enterprise",
      settings: { image: "img", memoryMb: 1024, cpus: 1, pidsLimit: 100, shmMb: 64 },
      tokens,
      gateway: new AgentGateway(async () => undefined, log),
      serverHost: "0.0.0.0",
      serverPort: () => 7420,
      connect: async () => fake.docker,
      insideContainer: false,
    });
    await rt.detect(true);
    assert.deepEqual(await rt.serverAccess(), {
      llmBaseUrl: "http://host.docker.internal:7420/llm",
      extraHosts: ["host.docker.internal:host-gateway"],
    });
  });
});

describe("Runtimes", () => {
  test("dispatches by agent.runtime and destroys both kinds", async () => {
    const seen: string[] = [];
    const fake = (kind: string) =>
      new Proxy(
        {},
        {
          get: (_t, prop: string) =>
            prop === "isAvailable"
              ? () => true
              : async (...args: unknown[]) => {
                  seen.push(`${kind}.${prop}`);
                  return prop === "info" ? { kind, state: "running", desktop: false } : args[0];
                },
        },
      );
    const m = new Runtimes(fake("docker") as never, fake("local") as never, log, () => []);
    assert.equal((await m.info(agent({ runtime: "docker" }))).kind, "docker");
    assert.equal((await m.info(agent())).kind, "local");
    await m.destroy("X");
    assert.deepEqual(seen, ["docker.info", "local.info", "local.destroy", "docker.destroy"]);
    assert.equal(m.dockerAvailable(), true);
  });
});
