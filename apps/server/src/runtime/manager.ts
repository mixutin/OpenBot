/** RuntimeManager: picks the Docker or local environment for each agent. */
import type { Agent, RuntimeInfo } from "@openbot/shared";
import type { ClaudeLaunch, LaunchRequest, RuntimeManager } from "../agents/contracts.js";
import type { Logger } from "../lib/logger.js";
import type { DockerRuntime } from "./docker.js";
import { RuntimeError } from "./info.js";
import type { LocalRuntime } from "./local.js";

export class Runtimes implements RuntimeManager {
  constructor(
    readonly docker: DockerRuntime,
    readonly local: LocalRuntime,
    private readonly log: Logger,
    /** Values that must never reach a Claude Code process (the real API key). */
    private readonly secretValues: () => Array<string | undefined>,
  ) {}

  private pick(agent: Agent): DockerRuntime | LocalRuntime {
    return agent.runtime === "docker" ? this.docker : this.local;
  }

  dockerAvailable(): boolean {
    return this.docker.isAvailable();
  }

  info(agent: Agent): Promise<RuntimeInfo> {
    return this.pick(agent).info(agent);
  }

  ensure(agent: Agent): Promise<RuntimeInfo> {
    return this.pick(agent).ensure(agent);
  }

  stop(agent: Agent): Promise<RuntimeInfo> {
    return this.pick(agent).stop(agent);
  }

  reset(agent: Agent): Promise<RuntimeInfo> {
    return this.pick(agent).reset(agent);
  }

  /** Removes both kinds of environment: an agent may have switched runtimes. */
  async destroy(agentId: string): Promise<void> {
    await this.local.destroy(agentId);
    if (this.docker.isAvailable() || (await this.docker.detect())) {
      await this.docker.destroy(agentId).catch((err: Error) => this.log.warn(`Could not remove the container of agent ${agentId}: ${err.message}`));
    }
  }

  async launch(req: LaunchRequest): Promise<ClaudeLaunch> {
    if (!req.agent) throw new RuntimeError("No agent given.");
    return this.pick(req.agent).launch(req, this.secretValues);
  }

  exec(agent: Agent, command: string[], opts?: { timeoutMs?: number; input?: string }): Promise<string> {
    return this.pick(agent).exec(agent, command, opts);
  }

  /** Where the server can reach the agent's noVNC websocket (Docker desktops only). */
  desktopTarget(agent: Agent): Promise<{ host: string; port: number } | null> {
    return agent.runtime === "docker" ? this.docker.desktopTarget(agent) : Promise.resolve(null);
  }

  close(): Promise<void> {
    return this.docker.close();
  }
}
