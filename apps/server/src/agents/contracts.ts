/**
 * Interfaces between the agent modules, so they can be built and tested
 * separately:
 *
 *   runtime/   implements RuntimeManager (Docker + local environments), the
 *              Claude Code executable resolver, the LLM proxy and sudo.
 *   agents/    implements AgentRunner (orchestrator, Claude runs, approvals,
 *              agent routes) on top of RuntimeManager.
 *   phone/     implements PhoneService (calls) and uses AgentRunner for the
 *              conversation.
 *   connectors/ implements ConnectorManager (Discord/Telegram/Slack bots per
 *              agent) and uses AgentRunner.
 *
 * Each module registers itself with a ServerExtension and adds its service to
 * the ServerContext (see the module augmentation at the bottom).
 */
import type { SpawnedProcess, SpawnOptions } from "@anthropic-ai/claude-agent-sdk";
import type { Agent, AgentActivity, AgentConnector, AgentConnectorInput, PhoneCall, RuntimeInfo } from "@openbot/shared";

// ---------------------------------------------------------------- runtimes

/** How Claude Code is launched for one run of an agent. */
export interface ClaudeLaunch {
  /**
   * Passed to the SDK as Options.spawnClaudeCodeProcess. For Docker it runs
   * the CLI inside the agent's container with `docker exec -i`; for local
   * runtimes it spawns the resolved Claude Code executable on the host.
   */
  spawn: (options: SpawnOptions) => SpawnedProcess;
  /**
   * Pass as Options.pathToClaudeCodeExecutable. Without it the SDK insists on
   * finding its own bundled binary before calling spawn, which may not exist
   * (e.g. the server image ships none). "claude" for Docker, the resolved
   * host path for local runtimes.
   */
  executable?: string;
  /** Working directory for Claude Code, as seen by the process (container path for Docker). */
  cwd: string;
  /**
   * Environment for the Claude Code process: ANTHROPIC_BASE_URL (the LLM
   * proxy as reachable from where the process runs), ANTHROPIC_AUTH_TOKEN (a
   * per-run token the proxy maps back to agent + person), SUDO_ASKPASS when
   * sudo is allowed, DISPLAY when there is a desktop. Never the real API key.
   */
  env: Record<string, string>;
  /** Claude Code sandbox settings for Options.sandbox (local sandboxed runtime only). */
  sandbox?: Record<string, unknown>;
  /**
   * MCP servers that the runtime provides, keyed by name, in the SDK's
   * McpServerConfig shape (e.g. the in-container desktop-control server).
   */
  mcpServers: Record<string, unknown>;
  /** Short description of the environment for the system prompt (OS, folders, desktop size, sudo). */
  describe: string;
  /** Revoke the per-run token and any other per-run resources. */
  release(): void;
}

export interface LaunchRequest {
  agent: Agent;
  /** Person on whose behalf this run happens (for usage accounting and sudo), if any. */
  userId: string | null;
  runId: string;
  /** "external" for connector and phone conversations (outside people); default "workspace". */
  surface?: "workspace" | "external";
}

export interface RuntimeManager {
  /** Docker is reachable, so "docker" runtimes can run. */
  dockerAvailable(): boolean;
  info(agent: Agent): Promise<RuntimeInfo>;
  /** Make sure the agent's environment exists and runs (creates the container on first use). */
  ensure(agent: Agent): Promise<RuntimeInfo>;
  stop(agent: Agent): Promise<RuntimeInfo>;
  /** Throw away the environment (container + volume, or folder) and start fresh next time. */
  reset(agent: Agent): Promise<RuntimeInfo>;
  /** Delete everything for an agent that is being deleted. */
  destroy(agentId: string): Promise<void>;
  /** Prepare a Claude Code launch for one run. Calls ensure() first. */
  launch(req: LaunchRequest): Promise<ClaudeLaunch>;
  /**
   * Run a single command in the agent's environment (used by tools like the
   * phone/desktop helpers). Resolves with stdout; rejects on non-zero exit.
   */
  exec(agent: Agent, command: string[], opts?: { timeoutMs?: number; input?: string }): Promise<string>;
}

// ---------------------------------------------------------------- runner

/** Who an external (non-workspace) message comes from, e.g. a Discord user. */
export interface ExternalAuthor {
  platform: string;
  id: string;
  name: string;
}

export interface ExternalRequest {
  agentId: string;
  /** Conversation key for the Claude session, e.g. "discord:<guild>:<channel>:<thread>". */
  conversationKey: string;
  author: ExternalAuthor;
  /** The full user turn (already formatted with context by the caller). */
  prompt: string;
  /** Formatting hint for the reply, e.g. "Discord markdown". */
  formatting: string;
  /** Model for this conversation (e.g. a connector's model choice). Default: the agent's model. */
  model?: string;
  signal?: AbortSignal;
  /** Called with text deltas while the agent writes, if the caller wants to stream. */
  onDelta?: (delta: string) => void;
  onActivity?: (activity: AgentActivity) => void;
  /** Talk only, no tools at all (e.g. a phone caller whose number isn't verified). */
  noTools?: boolean;
  /** "phone" for calls with a member; anything else (default) is an outside chat where anyone may write. */
  source?: "connector" | "phone";
}

export interface ExternalResult {
  text: string;
  costUsd?: number;
}

export interface AgentRunner {
  /**
   * Ask an agent something from outside the workspace chat (connectors,
   * phone). Uses the agent's environment, personality and tools; sessions are
   * keyed by conversationKey. Workspace-only tools (posting to channels) are
   * not offered.
   */
  runExternal(req: ExternalRequest): Promise<ExternalResult>;
  /** Abort every run of an agent (e.g. before its runtime is reset). */
  stopAgent(agentId: string): void;
  /** Number of runs in progress. */
  activeRuns(): number;
}

// ---------------------------------------------------------------- phone

export interface PlaceCallRequest {
  agentId: string;
  userId: string;
  /** Why the agent is calling; spoken first, then the conversation begins. */
  reason: string;
  /** Workspace context for the conversation (e.g. channel and task summary). */
  context?: string;
  channelId?: string;
}

export interface PhoneService {
  configured(): boolean;
  /** Start an outbound call. Resolves once the provider accepted it. */
  placeCall(req: PlaceCallRequest): Promise<PhoneCall>;
  listCalls(limit?: number): PhoneCall[];
}

// ---------------------------------------------------------------- connectors

export interface ConnectorManager {
  list(agentId: string): AgentConnector[];
  create(agentId: string, input: AgentConnectorInput): Promise<AgentConnector>;
  update(agentId: string, connectorId: string, input: Partial<AgentConnectorInput>): Promise<AgentConnector>;
  remove(agentId: string, connectorId: string): Promise<void>;
  /** Stop every connector of an agent (agent deleted). */
  removeAll(agentId: string): Promise<void>;
}

// ---------------------------------------------------------------- context

declare module "../context.js" {
  interface ServerContext {
    runtimes: RuntimeManager;
    runner: AgentRunner;
    /** Present when the phone module is loaded. */
    phone?: PhoneService;
    connectors?: ConnectorManager;
  }
}
