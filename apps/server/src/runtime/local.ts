/**
 * LocalRuntime: the agent works in <dataDir>/agents/<id>/work on the host.
 *
 * - Sandboxed (default): Claude Code's own sandbox (Seatbelt on macOS,
 *   bubblewrap on Linux/WSL2) limits shell commands to writing inside the
 *   agent's folder and keeps them away from OpenBot's data and common
 *   credential files. Native Windows has no sandbox, so this is refused there.
 * - Full access (capabilities.fullAccess, individual mode only): no sandbox,
 *   the user's own permissions; optional sudo through the askpass helper.
 *
 * Each agent gets its own CLAUDE_CONFIG_DIR, so agents don't share settings,
 * memory or sessions with each other or with the person's own Claude Code.
 */
import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { Agent, Mode, RuntimeInfo } from "@openbot/shared";
import type { ClaudeLaunch, LaunchRequest } from "../agents/contracts.js";
import type { Logger } from "../lib/logger.js";
import type { RunTokens } from "../llm/tokens.js";
import type { ClaudeBinaryResolver } from "./claude-binary.js";
import { collect } from "./docker.js";
import { isInside } from "../agents/tool-paths.js";
import { claudeArgs, localProcessEnv, sandboxedProcessEnv, scrubEnv } from "./env.js";
import { errorInfo, RuntimeError, runtimeInfo } from "./info.js";
import { ASKPASS_PATH } from "./sudo.js";

/** Domains sandboxed shell commands may reach without asking (others raise a permission request). */
export const SANDBOX_ALLOWED_DOMAINS = [
  "github.com",
  "*.github.com",
  "*.githubusercontent.com",
  "registry.npmjs.org",
  "*.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "deb.debian.org",
  "archive.ubuntu.com",
];

/**
 * Folders in the home folder sandboxed commands may still read (relative to it): developer
 * toolchains and caches. Everything else in the home folder (browser profiles, the desktop
 * app's profile, config files, credentials) is off limits.
 */
export const TOOLCHAIN_HOME_PATHS = [
  ".gitconfig",
  ".cache",
  ".npm",
  ".nvm",
  ".volta",
  ".fnm",
  ".bun",
  ".deno",
  ".yarn",
  ".cargo",
  ".rustup",
  ".pyenv",
  ".rbenv",
  ".gem",
  ".asdf",
  ".sdkman",
  ".m2",
  ".gradle",
  "go",
  ".local/bin",
  ".local/lib",
];

export interface LocalRuntimeOptions {
  dataDir: string;
  mode: Mode;
  log: Logger;
  tokens: RunTokens;
  resolver: Pick<ClaudeBinaryResolver, "resolve">;
  serverPort: () => number | null;
  /** Whether this person has a sudo password stored. */
  sudoAvailable: (userId: string) => boolean;
  /** Writes the askpass helper and returns its path. */
  askpassPath: () => string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  spawn?: typeof nodeSpawn;
}

export class LocalRuntime {
  private readonly platform: NodeJS.Platform;
  private readonly home: string;
  private readonly spawnImpl: typeof nodeSpawn;

  constructor(private readonly opts: LocalRuntimeOptions) {
    this.platform = opts.platform ?? process.platform;
    this.home = opts.homeDir ?? os.homedir();
    this.spawnImpl = opts.spawn ?? nodeSpawn;
  }

  agentDir(agentId: string): string {
    return path.join(this.opts.dataDir, "agents", agentId);
  }
  workDir(agentId: string): string {
    return path.join(this.agentDir(agentId), "work");
  }
  private configDir(agentId: string): string {
    return path.join(this.agentDir(agentId), "claude");
  }

  /** Why this agent can't run locally here, or null. */
  problem(agent: Agent): string | null {
    if (agent.capabilities.fullAccess) {
      if (this.opts.mode !== "individual") return "Full access to the computer is only available when OpenBot runs on your own computer (individual mode).";
      return null;
    }
    if (this.platform === "win32") {
      return "Windows has no sandbox for local agents. Use a Docker container environment (install Docker Desktop), or turn on full access for this agent.";
    }
    return null;
  }

  async info(agent: Agent): Promise<RuntimeInfo> {
    const problem = this.problem(agent);
    if (problem) return errorInfo("local", problem);
    return runtimeInfo("local", fs.existsSync(this.workDir(agent.id)) ? "running" : "missing");
  }

  async ensure(agent: Agent): Promise<RuntimeInfo> {
    const problem = this.problem(agent);
    if (problem) throw new RuntimeError(problem, "runtime_unavailable");
    fs.mkdirSync(this.workDir(agent.id), { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.configDir(agent.id), { recursive: true, mode: 0o700 });
    return runtimeInfo("local", "running");
  }

  /** Nothing keeps running between runs, so there is nothing to stop. */
  async stop(agent: Agent): Promise<RuntimeInfo> {
    return this.info(agent);
  }

  async reset(agent: Agent): Promise<RuntimeInfo> {
    await this.destroy(agent.id);
    return runtimeInfo("local", "missing");
  }

  async destroy(agentId: string): Promise<void> {
    this.opts.tokens.revokeAgent(agentId);
    await fs.promises.rm(this.agentDir(agentId), { recursive: true, force: true });
  }

  sandboxSettings(agentId: string): Record<string, unknown> {
    const work = this.workDir(agentId);
    const dataDir = path.resolve(this.opts.dataDir);
    // A toolchain folder that holds OpenBot's data (an unusual data folder setting) is not re-opened.
    const toolchains = TOOLCHAIN_HOME_PATHS.map((p) => path.join(this.home, p)).filter((p) => !isInside(dataDir, p));
    return {
      enabled: true,
      failIfUnavailable: true,
      autoAllowBashIfSandboxed: true,
      allowUnsandboxedCommands: false,
      filesystem: {
        allowWrite: [work],
        denyRead: [this.home, dataDir],
        allowRead: [work, ...toolchains],
      },
      network: { allowedDomains: SANDBOX_ALLOWED_DOMAINS },
    };
  }

  async launch(req: LaunchRequest, secretValues: () => Array<string | undefined>): Promise<ClaudeLaunch> {
    const { agent } = req;
    await this.ensure(agent);
    const port = this.opts.serverPort();
    if (!port) throw new RuntimeError("The server isn't listening yet, so Claude Code can't reach it.", "not_listening");
    const claude = await this.opts.resolver.resolve();
    const token = this.opts.tokens.issue({ agentId: agent.id, userId: req.userId, runId: req.runId });
    const fullAccess = Boolean(agent.capabilities.fullAccess);
    // sudo only for a person's own workspace runs: never for outside chats or phone calls.
    const external = req.surface === "external" || !req.userId;
    const sudo = fullAccess && Boolean(agent.capabilities.sudo) && this.platform !== "win32" && !external && this.opts.sudoAvailable(req.userId!);
    const cwd = this.workDir(agent.id);

    const env: Record<string, string> = {
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}/llm`,
      ANTHROPIC_AUTH_TOKEN: token,
      CLAUDE_CONFIG_DIR: this.configDir(agent.id),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
    };
    if (sudo) {
      env.SUDO_ASKPASS = this.opts.askpassPath();
      env.OPENBOT_SUDO_URL = `http://127.0.0.1:${port}${ASKPASS_PATH}`;
      env.OPENBOT_SUDO_TOKEN = token;
    }

    return {
      executable: claude.path,
      spawn: (options: SpawnOptions) => this.spawnClaude(claude.path, options, env, secretValues(), cwd, !fullAccess),
      cwd,
      env,
      sandbox: fullAccess ? undefined : this.sandboxSettings(agent.id),
      mcpServers: {},
      describe: this.describe(agent, cwd, fullAccess, sudo, external),
      release: () => this.opts.tokens.revoke(token),
    };
  }

  private spawnClaude(
    file: string,
    options: SpawnOptions,
    env: Record<string, string>,
    secrets: Array<string | undefined>,
    cwd: string,
    sandboxed: boolean,
  ): SpawnedProcess {
    const child = this.spawnImpl(file, claudeArgs(options.args), {
      cwd: options.cwd ?? cwd,
      // Sandboxed agents get only the basics, not the person's tokens from the environment.
      env: sandboxed ? sandboxedProcessEnv(options.env, env, secrets) : localProcessEnv(options.env, env, secrets),
      stdio: ["pipe", "pipe", "pipe"],
      signal: options.signal,
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    // Claude Code's stderr is only useful for debugging; don't let it fill the pipe.
    child.stderr.on("data", (c: Buffer) => this.opts.log.debug(`claude: ${c.toString("utf8").trimEnd().slice(0, 2000)}`));
    return child;
  }

  /** Run a command in the agent's folder (not sandboxed: for the server's own helpers only). */
  async exec(agent: Agent, command: string[], opts: { timeoutMs?: number; input?: string } = {}): Promise<string> {
    if (!command.length) throw new RuntimeError("No command given.");
    await this.ensure(agent);
    const child = this.spawnImpl(command[0]!, command.slice(1), {
      cwd: this.workDir(agent.id),
      env: scrubEnv(process.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    }) as ChildProcessWithoutNullStreams;
    let stderr = "";
    child.stderr.on("data", (c: Buffer) => (stderr = (stderr + c.toString("utf8")).slice(-4096)));
    return collect(Object.assign(child, { get stderrText() { return stderr; } }), opts);
  }

  private describe(agent: Agent, cwd: string, fullAccess: boolean, sudo: boolean, external: boolean): string {
    const osName = this.platform === "darwin" ? "macOS" : this.platform === "win32" ? "Windows" : "Linux";
    if (!fullAccess) {
      return [
        `You work on the person's ${osName} computer in your own folder ${cwd}.`,
        "Shell commands run in a sandbox: they can only change files inside that folder and can't read the person's home folder (apart from developer tool folders) or OpenBot's data. Reading or changing files outside your folder needs the person's approval.",
        "Some websites may need the person's approval the first time. You have no desktop or browser window here.",
      ].join(" ");
    }
    const parts = [
      `You work directly on the person's ${osName} computer with their full permissions, starting in ${cwd}.`,
      "Anything you do affects their real files and system: prefer working in that folder, and ask before deleting, overwriting or installing things outside it.",
    ];
    if (sudo) parts.push('For administrator commands use "sudo -A <command>" (never plain sudo, and never ask for the password); the person may have to approve each use.');
    else if (agent.capabilities.sudo && external) parts.push("sudo isn't available in outside chats and phone calls.");
    else if (agent.capabilities.sudo) parts.push("sudo isn't available right now: the person hasn't stored a sudo password in OpenBot.");
    else parts.push("You can't use sudo.");
    return parts.join(" ");
  }
}
