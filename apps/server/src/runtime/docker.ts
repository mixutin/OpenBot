/**
 * DockerRuntime: one long-lived container per agent from the runtime image.
 *
 * - Container `openbot-agent-<id>` (label openbot.agent=<id>) on the bridge
 *   network `openbot-agents`, with a named volume for /home/agent (the work
 *   folder, Claude Code's sessions and desktop settings survive restarts;
 *   reset/destroy delete it).
 * - Hardened: every capability dropped (the image runs as the unprivileged
 *   user "agent" and needs none), no-new-privileges, memory/CPU/PID limits,
 *   no Docker socket, no host folders. The root filesystem stays writable:
 *   the desktop writes outside /home and /tmp (X11, dbus, Firefox).
 * - noVNC (port 6080) is published on 127.0.0.1 only, on a random port; the
 *   server proxies it to signed-in people. websockify asks for a per-agent
 *   password (derived from the server secret), so other agent containers on
 *   the network can't open the desktop; the network also has inter-container
 *   traffic turned off unless the server itself runs in a container on it.
 * - Claude Code runs inside with `docker exec` (see docker-process.ts) and
 *   reaches the server's LLM proxy at host.docker.internal.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { Agent, Mode, RuntimeInfo } from "@openbot/shared";
import Docker from "dockerode";
import type { ClaudeLaunch, LaunchRequest } from "../agents/contracts.js";
import type { Logger } from "../lib/logger.js";
import type { RunTokens } from "../llm/tokens.js";
import { AGENT_NETWORK, type RuntimeSettings } from "./config.js";
import { DockerExecProcess } from "./docker-process.js";
import { claudeArgs, containerProcessEnv } from "./env.js";
import type { AgentGateway } from "./gateway.js";
import { DOCKER_UNAVAILABLE, errorInfo, RuntimeError, runtimeInfo } from "./info.js";

export const CONTAINER_HOME = "/home/agent";
export const CONTAINER_WORKDIR = "/home/agent/work";
export const CONTAINER_USER = "agent";
export const NOVNC_PORT = 6080;
export const SCREEN = { width: 1280, height: 800 };
/** The desktop-control MCP server inside the image (runtime/desktop/mcp.json). */
export const DESKTOP_MCP = { type: "stdio", command: "node", args: ["/opt/openbot/desktop-mcp.js"], env: { DISPLAY: ":1" } } as const;

export const containerName = (agentId: string) => `openbot-agent-${agentId.toLowerCase()}`;
export const volumeName = (agentId: string) => `openbot-agent-${agentId.toLowerCase()}-home`;

const LABEL_AGENT = "openbot.agent";
const LABEL_CONFIG = "openbot.config";
const LABEL_DESKTOP = "openbot.desktop";
const DETECT_TIMEOUT_MS = 3000;
const RECHECK_INTERVAL_MS = 10_000;

/** websockify's Basic auth user for the per-agent desktop password. */
export const DESKTOP_USER = "openbot";

/** Where the server opens an agent's noVNC websocket, and the headers it sends. */
export interface DesktopTarget {
  host: string;
  port: number;
  headers?: Record<string, string>;
}

/** How agent containers reach this server. */
export interface ServerAccess {
  /** ANTHROPIC_BASE_URL for Claude Code in the container. */
  llmBaseUrl: string;
  /** ExtraHosts entries the container needs (part of its config). */
  extraHosts: string[];
}

export interface DockerRuntimeOptions {
  log: Logger;
  mode: Mode;
  settings: RuntimeSettings;
  tokens: RunTokens;
  gateway: AgentGateway;
  /** Host the main server listens on, and its port once listening. */
  serverHost: string;
  serverPort: () => number | null;
  /** Called whenever Docker becomes reachable or unreachable. */
  onAvailability?: (available: boolean) => void;
  /** Find a Docker daemon. Default: the usual sockets/pipes; tests pass a fake. */
  connect?: () => Promise<Docker | null>;
  /** The server itself runs in a container (default: /.dockerenv exists). */
  insideContainer?: boolean;
  /** The agents' network subnets, whenever they are learned (an empty list: no such network yet, or no Docker). */
  onAgentNetworks?: (subnets: string[]) => void;
  /** Per-agent desktop (noVNC) password, stable across restarts. Unset: no password (tests). */
  desktopPassword?: (agentId: string) => string;
  platform?: NodeJS.Platform;
}

const statusOf = (err: unknown): number | undefined => (err as { statusCode?: number })?.statusCode;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out")), ms);
    timer.unref();
    promise.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** Docker clients to try: DOCKER_HOST/default socket, then Docker Desktop, rootless, Colima, OrbStack, Rancher. */
export function dockerCandidates(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Docker[] {
  const out: Docker[] = [new Docker()];
  if (env.DOCKER_HOST || process.platform === "win32") return out;
  const sockets = [
    path.join(home, ".docker", "run", "docker.sock"),
    path.join(home, ".docker", "desktop", "docker.sock"),
    env.XDG_RUNTIME_DIR ? path.join(env.XDG_RUNTIME_DIR, "docker.sock") : "",
    path.join(home, ".colima", "default", "docker.sock"),
    path.join(home, ".orbstack", "run", "docker.sock"),
    path.join(home, ".rd", "docker.sock"),
  ];
  for (const socketPath of sockets) if (socketPath && fs.existsSync(socketPath)) out.push(new Docker({ socketPath }));
  return out;
}

async function connectDefault(): Promise<Docker | null> {
  for (const docker of dockerCandidates()) {
    try {
      await withTimeout(docker.ping(), DETECT_TIMEOUT_MS);
      return docker;
    } catch {
      /* try the next one */
    }
  }
  return null;
}

function subnetsOf(net: Docker.NetworkInspectInfo | null): string[] {
  return (net?.IPAM?.Config ?? []).map((c) => c.Subnet).filter((s): s is string => Boolean(s));
}

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

export class DockerRuntime {
  private docker: Docker | null = null;
  private available = false;
  private lastCheck = 0;
  private detecting: Promise<boolean> | null = null;
  private dockerDesktop = false;
  private network: Promise<{ gateway: string | null }> | null = null;
  private access: Promise<ServerAccess> | null = null;
  private readonly ensuring = new Map<string, Promise<RuntimeInfo>>();
  private readonly lastError = new Map<string, string>();
  /** Containers this server started (stopped on shutdown in individual mode). */
  private readonly started = new Set<string>();
  private readonly platform: NodeJS.Platform;
  private readonly insideContainer: boolean;

  constructor(private readonly opts: DockerRuntimeOptions) {
    this.platform = opts.platform ?? process.platform;
    this.insideContainer = opts.insideContainer ?? fs.existsSync("/.dockerenv");
  }

  isAvailable(): boolean {
    return this.available;
  }

  /** Look for Docker (single flight). Safe to call often: rechecks at most every few seconds unless forced. */
  detect(force = false): Promise<boolean> {
    if (this.detecting) return this.detecting;
    if (!force && Date.now() - this.lastCheck < RECHECK_INTERVAL_MS) return Promise.resolve(this.available);
    this.detecting = (async () => {
      let docker: Docker | null = null;
      try {
        if (this.docker) {
          await withTimeout(this.docker.ping(), DETECT_TIMEOUT_MS)
            .then(() => (docker = this.docker))
            .catch(() => undefined);
        }
        docker ??= await (this.opts.connect ?? connectDefault)();
        if (docker) {
          const info = (await withTimeout(docker.info(), DETECT_TIMEOUT_MS).catch(() => null)) as { OperatingSystem?: string } | null;
          this.dockerDesktop = /docker desktop/i.test(info?.OperatingSystem ?? "");
          const net = (await withTimeout(docker.getNetwork(AGENT_NETWORK).inspect(), DETECT_TIMEOUT_MS).catch(() => null)) as Docker.NetworkInspectInfo | null;
          this.opts.onAgentNetworks?.(subnetsOf(net));
        } else {
          this.opts.onAgentNetworks?.([]);
        }
      } catch {
        docker = null;
      }
      const was = this.available;
      if (docker !== this.docker) {
        this.network = null;
        this.access = null;
      }
      this.docker = docker;
      this.available = Boolean(docker);
      this.lastCheck = Date.now();
      if (was !== this.available) {
        this.opts.log.info(this.available ? "Docker is available: agents can use container environments." : "Docker is not available.");
      }
      this.opts.onAvailability?.(this.available);
      return this.available;
    })().finally(() => {
      this.detecting = null;
    });
    return this.detecting;
  }

  private async client(): Promise<Docker> {
    if (!this.available || !this.docker) await this.detect(true);
    if (!this.docker) throw new RuntimeError(DOCKER_UNAVAILABLE, "docker_unavailable");
    return this.docker;
  }

  private markUnavailableOnConnectionError(err: unknown): void {
    const code = (err as { code?: string })?.code;
    if (code === "ECONNREFUSED" || code === "ENOENT" || code === "EPIPE") {
      this.available = false;
      this.lastCheck = 0;
      this.opts.onAvailability?.(false);
    }
  }

  // ------------------------------------------------------------------ network

  private ensureNetwork(docker: Docker): Promise<{ gateway: string | null }> {
    this.network ??= (async () => {
      const net = docker.getNetwork(AGENT_NETWORK);
      let info: Docker.NetworkInspectInfo;
      try {
        info = await net.inspect();
      } catch (err) {
        if (statusOf(err) !== 404) throw err;
        try {
          await docker.createNetwork({
            Name: AGENT_NETWORK,
            Driver: "bridge",
            CheckDuplicate: true,
            Labels: { "openbot.network": "agents" },
            // Agents can't reach each other. A server running in a container joins this network
            // and must reach the agents (and they its LLM relay), so it keeps the default there.
            Options: this.insideContainer ? {} : { "com.docker.network.bridge.enable_icc": "false" },
          });
        } catch (createErr) {
          if (statusOf(createErr) !== 409) throw createErr;
        }
        info = await net.inspect();
      }
      this.opts.onAgentNetworks?.(subnetsOf(info));
      if (!this.insideContainer && info.Options?.["com.docker.network.bridge.enable_icc"] !== "false") {
        this.opts.log.warn(
          `The ${AGENT_NETWORK} Docker network lets containers talk to each other (it was created by an older version). ` +
            `Remove it (stop the agent containers, then \`docker network rm ${AGENT_NETWORK}\`) so OpenBot recreates it isolated.`,
        );
      }
      return { gateway: info.IPAM?.Config?.[0]?.Gateway ?? null };
    })().catch((err) => {
      this.network = null;
      throw err;
    });
    return this.network;
  }

  /** Our own container's id, when the server runs in Docker (its hostname). */
  private async selfContainer(docker: Docker): Promise<Docker.ContainerInspectInfo | null> {
    if (!this.insideContainer) return null;
    try {
      return await docker.getContainer(os.hostname()).inspect();
    } catch {
      return null;
    }
  }

  /** Work out (once per Docker connection) how containers reach the LLM proxy. */
  serverAccess(): Promise<ServerAccess> {
    this.access ??= this.computeAccess().catch((err) => {
      this.access = null;
      throw err;
    });
    return this.access;
  }

  private async computeAccess(): Promise<ServerAccess> {
    const port = this.opts.serverPort();
    if (this.opts.settings.serverUrl) return { llmBaseUrl: `${this.opts.settings.serverUrl}/llm`, extraHosts: [] };
    if (!port) throw new RuntimeError("The server isn't listening yet, so agents can't reach it.", "not_listening");
    const docker = await this.client();
    const { gateway } = await this.ensureNetwork(docker);

    // Server in a container: join the agents' network and use our address there.
    const self = await this.selfContainer(docker);
    if (self) {
      let ip = self.NetworkSettings?.Networks?.[AGENT_NETWORK]?.IPAddress;
      if (!ip) {
        await docker
          .getNetwork(AGENT_NETWORK)
          .connect({ Container: self.Id })
          .catch((err: Error) => this.opts.log.warn(`Could not join the ${AGENT_NETWORK} network: ${err.message}`));
        ip = (await docker.getContainer(self.Id).inspect()).NetworkSettings?.Networks?.[AGENT_NETWORK]?.IPAddress;
      }
      if (ip) return { llmBaseUrl: `http://${ip}:${port}/llm`, extraHosts: [] };
    }

    // Listening on all interfaces (enterprise): the host-gateway address reaches the main port.
    if (!isLoopback(this.opts.serverHost)) {
      return { llmBaseUrl: `http://host.docker.internal:${port}/llm`, extraHosts: ["host.docker.internal:host-gateway"] };
    }

    // Loopback only (individual): serve /llm on a separate listener containers can reach.
    const nativeLinux = this.platform === "linux" && !this.dockerDesktop;
    if (nativeLinux && gateway) {
      try {
        const { port: gwPort } = await this.opts.gateway.listen(gateway);
        return { llmBaseUrl: `http://host.docker.internal:${gwPort}/llm`, extraHosts: [`host.docker.internal:${gateway}`] };
      } catch (err) {
        this.opts.log.warn(`Could not listen on the agents' network gateway ${gateway} (${(err as Error).message}); trying loopback.`);
      }
    }
    // Docker Desktop forwards host.docker.internal to the host's loopback.
    const { port: gwPort } = await this.opts.gateway.listen("127.0.0.1");
    return { llmBaseUrl: `http://host.docker.internal:${gwPort}/llm`, extraHosts: ["host.docker.internal:host-gateway"] };
  }

  // ------------------------------------------------------------------ lifecycle

  private desktopEnabled(agent: Agent): boolean {
    return Boolean(agent.capabilities.desktop);
  }

  private async inspect(docker: Docker, agentId: string): Promise<Docker.ContainerInspectInfo | null> {
    try {
      return await docker.getContainer(containerName(agentId)).inspect();
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw err;
    }
  }

  private toInfo(agent: Agent, c: Docker.ContainerInspectInfo | null): RuntimeInfo {
    if (!c) {
      const error = this.lastError.get(agent.id);
      return error ? errorInfo("docker", error) : runtimeInfo("docker", "missing");
    }
    const desktop = this.desktopEnabled(agent) && c.Config?.Labels?.[LABEL_DESKTOP] === "1";
    const s = c.State;
    if (s.Running && !s.Paused && !s.Restarting) {
      const starting = s.Health?.Status === "starting";
      return runtimeInfo("docker", starting ? "starting" : "running", { desktop, detail: starting ? "The desktop is starting." : undefined });
    }
    if (s.Restarting) return runtimeInfo("docker", "starting");
    if (s.Status === "dead" || (s.Error && s.Error.length > 0)) return errorInfo("docker", s.Error || "The container stopped working.");
    return runtimeInfo("docker", "stopped", { detail: this.lastError.get(agent.id) });
  }

  async info(agent: Agent): Promise<RuntimeInfo> {
    if (!(await this.detect())) return errorInfo("docker", DOCKER_UNAVAILABLE);
    if (this.ensuring.has(agent.id)) return runtimeInfo("docker", "starting");
    try {
      return this.toInfo(agent, await this.inspect(this.docker!, agent.id));
    } catch (err) {
      this.markUnavailableOnConnectionError(err);
      return errorInfo("docker", `Couldn't read the container's state: ${(err as Error).message}`);
    }
  }

  /** What the container is created with; a change means it is recreated (the volume stays). */
  private containerSpec(agent: Agent, access: ServerAccess): { hash: string; options: Docker.ContainerCreateOptions } {
    const s = this.opts.settings;
    const desktop = this.desktopEnabled(agent);
    const password = desktop ? this.opts.desktopPassword?.(agent.id) : undefined;
    // v2: the desktop password; older containers are recreated (the volume stays).
    const config = { image: s.image, desktop, memoryMb: s.memoryMb, cpus: s.cpus, pids: s.pidsLimit, shm: s.shmMb, hosts: access.extraHosts, auth: Boolean(password), v: 2 };
    const hash = createHash("sha256").update(JSON.stringify(config)).digest("hex").slice(0, 16);
    const options: Docker.ContainerCreateOptions = {
      name: containerName(agent.id),
      Image: s.image,
      Hostname: agent.handle.replace(/[^a-z0-9-]/g, "-").slice(0, 63) || "agent",
      Labels: { [LABEL_AGENT]: agent.id, [LABEL_CONFIG]: hash, [LABEL_DESKTOP]: desktop ? "1" : "0" },
      Env: [`DESKTOP=${desktop ? 1 : 0}`, `SCREEN_WIDTH=${SCREEN.width}`, `SCREEN_HEIGHT=${SCREEN.height}`, ...(password ? [`NOVNC_PASSWORD=${password}`] : [])],
      User: CONTAINER_USER,
      WorkingDir: CONTAINER_WORKDIR,
      ExposedPorts: desktop ? { [`${NOVNC_PORT}/tcp`]: {} } : {},
      HostConfig: {
        Mounts: [{ Type: "volume", Source: volumeName(agent.id), Target: CONTAINER_HOME }],
        Memory: s.memoryMb * 1024 * 1024,
        MemorySwap: s.memoryMb * 1024 * 1024,
        NanoCpus: Math.round(s.cpus * 1e9),
        PidsLimit: s.pidsLimit,
        ShmSize: s.shmMb * 1024 * 1024,
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
        Privileged: false,
        NetworkMode: AGENT_NETWORK,
        ExtraHosts: access.extraHosts,
        PortBindings: desktop ? { [`${NOVNC_PORT}/tcp`]: [{ HostIp: "127.0.0.1", HostPort: "" }] } : {},
        RestartPolicy: { Name: this.opts.mode === "enterprise" ? "unless-stopped" : "no" },
        LogConfig: { Type: "json-file", Config: { "max-size": "10m", "max-file": "2" } },
      },
    };
    return { hash, options };
  }

  private async ensureImage(docker: Docker): Promise<void> {
    const image = this.opts.settings.image;
    try {
      await docker.getImage(image).inspect();
      return;
    } catch (err) {
      if (statusOf(err) !== 404) throw err;
    }
    this.opts.log.info(`Pulling the agent runtime image ${image}…`);
    try {
      const stream = await docker.pull(image);
      await new Promise<void>((resolve, reject) => docker.modem.followProgress(stream, (err: Error | null) => (err ? reject(err) : resolve())));
    } catch (err) {
      throw new RuntimeError(
        `The agent runtime image ${image} isn't on this computer and couldn't be downloaded (${(err as Error).message}). Build it with runtime/build.sh, or set OPENBOT_RUNTIME_IMAGE.`,
        "image_missing",
      );
    }
  }

  ensure(agent: Agent): Promise<RuntimeInfo> {
    let pending = this.ensuring.get(agent.id);
    if (!pending) {
      pending = this.doEnsure(agent)
        .then((info) => {
          this.lastError.delete(agent.id);
          return info;
        })
        .catch((err) => {
          this.markUnavailableOnConnectionError(err);
          const message = err instanceof RuntimeError ? err.message : `The container couldn't start: ${(err as Error).message}`;
          this.lastError.set(agent.id, message);
          throw err instanceof RuntimeError ? err : new RuntimeError(message, "container_failed");
        })
        .finally(() => this.ensuring.delete(agent.id));
      this.ensuring.set(agent.id, pending);
    }
    return pending;
  }

  private async doEnsure(agent: Agent): Promise<RuntimeInfo> {
    const docker = await this.client();
    const access = await this.serverAccess();
    const spec = this.containerSpec(agent, access);
    const container = docker.getContainer(containerName(agent.id));
    let current = await this.inspect(docker, agent.id);

    if (current && current.Config?.Labels?.[LABEL_CONFIG] !== spec.hash) {
      this.opts.log.info(`Recreating the container for agent ${agent.handle}: its settings changed.`);
      await container.remove({ force: true });
      current = null;
    }
    if (!current) {
      await this.ensureImage(docker);
      try {
        await docker.createVolume({ Name: volumeName(agent.id), Labels: { [LABEL_AGENT]: agent.id } });
      } catch (err) {
        if (statusOf(err) !== 409) throw err;
      }
      await docker.createContainer(spec.options);
      this.opts.log.info(`Created the container for agent ${agent.handle}.`);
    }
    if (!current?.State.Running) {
      try {
        await container.start();
      } catch (err) {
        if (statusOf(err) !== 304) throw err;
      }
    }
    if (current?.State.Paused) await container.unpause();
    this.started.add(agent.id);
    const info = this.toInfo(agent, await this.inspect(docker, agent.id));
    // A healthcheck still starting doesn't block work: Claude Code doesn't need the desktop to be up.
    return info.state === "starting" ? { ...info, state: "running", desktop: false } : info;
  }

  async stop(agent: Agent): Promise<RuntimeInfo> {
    const docker = await this.client();
    try {
      await docker.getContainer(containerName(agent.id)).stop({ t: 10 });
    } catch (err) {
      if (statusOf(err) !== 304 && statusOf(err) !== 404) throw err;
    }
    this.started.delete(agent.id);
    return this.info(agent);
  }

  /** Remove the container and its volume. */
  async destroy(agentId: string): Promise<void> {
    this.opts.tokens.revokeAgent(agentId);
    this.lastError.delete(agentId);
    this.started.delete(agentId);
    const docker = await this.client();
    try {
      await docker.getContainer(containerName(agentId)).remove({ force: true, v: false });
    } catch (err) {
      if (statusOf(err) !== 404) throw err;
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await docker.getVolume(volumeName(agentId)).remove();
        return;
      } catch (err) {
        if (statusOf(err) === 404) return;
        // The container's removal can take a moment to release the volume.
        if (statusOf(err) === 409 && attempt < 10) await new Promise((r) => setTimeout(r, 300));
        else throw err;
      }
    }
  }

  async reset(agent: Agent): Promise<RuntimeInfo> {
    await this.destroy(agent.id);
    return runtimeInfo("docker", "missing");
  }

  // ------------------------------------------------------------------ running things

  private process(docker: Docker, agentId: string, cmd: string[], env: Record<string, string>, signal?: AbortSignal): DockerExecProcess {
    return new DockerExecProcess({
      container: docker.getContainer(containerName(agentId)),
      demux: (stream, out, err) => docker.modem.demuxStream(stream, out, err),
      cmd,
      env,
      user: CONTAINER_USER,
      workdir: CONTAINER_WORKDIR,
      signal,
      log: this.opts.log,
    });
  }

  async launch(req: LaunchRequest, secretValues: () => Array<string | undefined>): Promise<ClaudeLaunch> {
    const { agent } = req;
    await this.ensure(agent);
    const docker = await this.client();
    const access = await this.serverAccess();
    const desktop = this.desktopEnabled(agent);
    const token = this.opts.tokens.issue({ agentId: agent.id, userId: req.userId, runId: req.runId });
    const env: Record<string, string> = {
      ANTHROPIC_BASE_URL: access.llmBaseUrl,
      ANTHROPIC_AUTH_TOKEN: token,
      HOME: CONTAINER_HOME,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      ...(desktop ? { DISPLAY: ":1" } : {}),
    };
    return {
      executable: "claude",
      spawn: (options: SpawnOptions) =>
        this.process(docker, agent.id, ["claude", ...claudeArgs(options.args)], containerProcessEnv(options.env, env, secretValues()), options.signal),
      cwd: CONTAINER_WORKDIR,
      env,
      mcpServers: desktop ? { desktop: { ...DESKTOP_MCP, args: [...DESKTOP_MCP.args], env: { ...DESKTOP_MCP.env } } } : {},
      describe: describeDocker(desktop),
      release: () => this.opts.tokens.revoke(token),
    };
  }

  async exec(agent: Agent, command: string[], opts: { timeoutMs?: number; input?: string } = {}): Promise<string> {
    if (!command.length) throw new RuntimeError("No command given.");
    await this.ensure(agent);
    const docker = await this.client();
    const env: Record<string, string> = this.desktopEnabled(agent) ? { DISPLAY: ":1", HOME: CONTAINER_HOME } : { HOME: CONTAINER_HOME };
    return collect(this.process(docker, agent.id, command, env), opts);
  }

  /** Where the server can open the agent's noVNC websocket, if its desktop runs. */
  async desktopTarget(agent: Agent): Promise<DesktopTarget | null> {
    if (!this.desktopEnabled(agent) || !(await this.detect())) return null;
    const c = await this.inspect(this.docker!, agent.id).catch(() => null);
    if (!c?.State.Running || c.Config?.Labels?.[LABEL_DESKTOP] !== "1") return null;
    const password = this.opts.desktopPassword?.(agent.id);
    const headers = password ? { authorization: `Basic ${Buffer.from(`${DESKTOP_USER}:${password}`).toString("base64")}` } : undefined;
    if (this.insideContainer) {
      const ip = c.NetworkSettings?.Networks?.[AGENT_NETWORK]?.IPAddress;
      if (ip) return { host: ip, port: NOVNC_PORT, headers };
    }
    const binding = c.NetworkSettings?.Ports?.[`${NOVNC_PORT}/tcp`]?.find((b) => b.HostIp === "127.0.0.1") ?? c.NetworkSettings?.Ports?.[`${NOVNC_PORT}/tcp`]?.[0];
    const port = Number(binding?.HostPort);
    return port ? { host: "127.0.0.1", port, headers } : null;
  }

  /** Server shutdown: in individual mode, stop the containers this server started. */
  async close(): Promise<void> {
    await this.opts.gateway.close();
    if (this.opts.mode !== "individual" || !this.docker || !this.started.size) return;
    const docker = this.docker;
    await Promise.allSettled([...this.started].map((id) => docker.getContainer(containerName(id)).stop({ t: 3 })));
    this.started.clear();
  }
}

/** Run a process to completion: stdout on exit code 0, otherwise an error with stderr. */
export function collect(
  proc: Pick<SpawnedProcess, "stdin" | "stdout" | "kill" | "on"> & { stderrText?: string },
  opts: { timeoutMs?: number; input?: string } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, opts.timeoutMs ?? 60_000);
    timer.unref();
    proc.stdout.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks).toString("utf8");
      if (timedOut) reject(new RuntimeError("The command timed out."));
      else if (code === 0) resolve(out);
      else reject(new RuntimeError(`The command failed (exit code ${code ?? "unknown"}): ${(proc.stderrText ?? "").trim().slice(-500) || out.trim().slice(-500)}`));
    });
    if (opts.input !== undefined) proc.stdin.write(opts.input);
    proc.stdin.end();
  });
}

export function describeDocker(desktop: boolean): string {
  const parts = [
    `You work in your own Linux container (Debian) as the user "agent", with your own home folder ${CONTAINER_HOME}. Your working folder is ${CONTAINER_WORKDIR}; files there are kept between conversations until your environment is reset.`,
    "You have internet access, common developer tools (git, Node.js, Python, build tools), and no sudo. Nothing you do here affects anyone's computer.",
  ];
  if (desktop) {
    parts.push(
      `You also have a virtual desktop (${SCREEN.width}x${SCREEN.height}, Openbox, Firefox ESR) on DISPLAY=:1. Use the "desktop" MCP tools (screenshot, click, type, key, scroll) to see and control it; people can watch it live.`,
    );
  }
  return parts.join(" ");
}
