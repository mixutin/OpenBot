/**
 * The runner: one Claude Code run of an agent through the Agent SDK.
 *
 * A workspace run posts a "streaming" placeholder reply, launches Claude Code
 * in the agent's environment (ctx.runtimes.launch), streams text deltas and
 * tool activity to the conversation, and finally stores the reply text,
 * status, cost and work trail. External runs (connectors, phone) use the same
 * path but hand deltas to the caller instead of posting.
 *
 * The SDK's query() is injectable so tests can run without Claude Code.
 */
import path from "node:path";
import {
  query as sdkQuery,
  type CanUseTool,
  type McpServerConfig,
  type Options,
  type SandboxSettings,
  type SDKMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { DEFAULT_MODEL, type Agent, type AgentActivity, type AgentStatus, type Message } from "@openbot/shared";
import type { ServerContext } from "../context.js";
import { nowIso } from "../db/index.js";
import { newId } from "../lib/ids.js";
import { activity, describeToolUse, MAX_STORED_ACTIVITY } from "./activity.js";
import type { ApprovalService } from "./approvals.js";
import type { AgentRunner, ClaudeLaunch, ExternalRequest, ExternalResult } from "./contracts.js";
import { buildTurnPrompt, ConversationReader } from "./conversation.js";
import type { McpStore } from "./mcp.js";
import { buildSystemPrompt, type SystemPromptInput } from "./prompt.js";
import { FILE_TOOLS, pathOutside, touchesProtected, type PathOptions } from "./tool-paths.js";
import { canCall, openbotMcpServer, type ToolContext } from "./tools.js";

/** The subset of the SDK's query() the runner uses. */
export type QueryFn = (params: { prompt: string; options?: Options }) => AsyncIterable<SDKMessage>;

/** Settings keys (ctx.settings.getValue) that cap one run, if set. */
export const MAX_TURNS_SETTING = "agentMaxTurns";
export const MAX_BUDGET_SETTING = "agentMaxBudgetUsd";

const READ_TOOLS = ["Read", "Glob", "Grep", "TodoWrite"];
const SHELL_TOOLS = ["Bash", "Edit", "Write", "NotebookEdit"];
const WEB_TOOLS = ["WebFetch", "WebSearch"];
const DESKTOP_NAME = /desktop|computer/i;
/** Tools a sandboxed local agent uses without asking (file tools are checked by path). */
const SANDBOX_SAFE_TOOLS = new Set(["TodoWrite", ...WEB_TOOLS]);

export const FRIENDLY = {
  noKey: "I can't start working yet: no Anthropic API key is set up. An admin can add one in Settings.",
  docker: "I couldn't start my environment because Docker isn't available on the server. Ask an admin to check that Docker is running.",
  runtime: (detail: string) => `I couldn't start my environment: ${detail}`,
  auth: "The Anthropic API key was rejected. An admin can check it in Settings.",
  billing: "The Anthropic account has a billing problem (for example, no credit left). An admin can check it in the Anthropic Console.",
  rateLimit: "The Anthropic API is rate limiting us right now. Try again in a minute.",
  overloaded: "The Anthropic API is overloaded right now. Try again in a minute.",
  maxTurns: "I stopped because I reached the step limit for one reply. Say \"continue\" and I'll pick up where I left off.",
  maxBudget: "I stopped because this reply reached its spending limit. Say \"continue\" if you want me to keep going.",
  sandbox:
    "I can't work in my sandbox because this computer is missing bubblewrap and socat. Install them (for example `sudo apt install bubblewrap socat`; the NixOS package includes them), or switch me to Docker or full access in my settings.",
  generic: (detail?: string) => `Something went wrong while I was working${detail ? `: ${detail.slice(0, 300)}` : "."}`,
};

type RunStatus = "complete" | "error" | "stopped";

interface ExecResult {
  status: RunStatus;
  text: string;
  sessionId: string | null;
  costUsd?: number;
  durationMs: number;
  /** Friendly error for people. */
  error?: string;
  /** Claude Code never got the prompt (no key, runtime failed): the session didn't change. */
  notStarted?: boolean;
  /** Resuming the stored session failed before any output; retry with a fresh session. */
  resumeFailed?: boolean;
}

interface ExecParams {
  agent: Agent;
  runId: string;
  userId: string | null;
  prompt: string;
  model: string;
  resume: string | null;
  controller: AbortController;
  surface: SystemPromptInput["surface"];
  channelId: string | null;
  threadRootId: string | null;
  onDelta: (delta: string) => void;
  onActivity: (activity: AgentActivity) => void;
  onPost?: (message: Message) => void;
  /** No tools at all: built-in, MCP and OpenBot's own. */
  noTools?: boolean;
  /** An outside chat (connector): no member directory, no phoning members. */
  outsideChat?: boolean;
}

interface ActiveRun {
  runId: string;
  agentId: string;
  controller: AbortController;
  channelId: string | null;
  threadRootId: string | null;
  userId: string | null;
  replyMessageId: string | null;
  text: string;
  activity: AgentActivity[];
  stopped: boolean;
  posts: number;
}

/** A workspace run request (built by the orchestrator). */
export interface WorkspaceRun {
  channelId: string;
  threadRootId: string | null;
  triggerMessageId: string;
  /** The person whose message started this (directly or through agent hand-offs). */
  userId: string | null;
  handoff?: { fromAgentId: string; hops: number; limit: number };
  /** Called for interim posts and the final reply, so agent mentions can be followed. */
  onAgentMessage?: (message: Message) => void;
}

export interface RunnerOptions {
  query?: QueryFn;
  /** Delay for batching stream deltas (default 50 ms). */
  streamThrottleMs?: number;
}

function isAbort(err: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (err instanceof Error && (err.name === "AbortError" || /aborted/i.test(err.message)));
}

function errorFromStatus(status: number | null | undefined): string | undefined {
  if (status === 401) return FRIENDLY.auth;
  if (status === 402) return FRIENDLY.billing;
  if (status === 429) return FRIENDLY.rateLimit;
  if (status === 529) return FRIENDLY.overloaded;
  return undefined;
}

/** A generic error, unless the detail shows a known setup problem. */
function genericError(detail?: string): string {
  if (detail && /sandbox (is )?required but unavailable|bubblewrap|socat not installed/i.test(detail)) return FRIENDLY.sandbox;
  return FRIENDLY.generic(detail);
}

function errorFromAssistant(code: string | undefined): string | undefined {
  switch (code) {
    case "authentication_failed":
      return FRIENDLY.auth;
    case "billing_error":
      return FRIENDLY.billing;
    case "rate_limit":
      return FRIENDLY.rateLimit;
    case "overloaded":
      return FRIENDLY.overloaded;
    default:
      return undefined;
  }
}

export class Runner implements AgentRunner {
  private readonly runs = new Map<string, ActiveRun>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly perAgent = new Map<string, number>();
  private readonly locks = new Map<string, Promise<unknown>>();
  /** Agents whose environment is being deleted or reset: runs wait before launching. */
  private readonly holds = new Map<string, Promise<void>>();
  /** Launches in progress per agent, so a hold can wait for them. */
  private readonly launching = new Map<string, Set<Promise<unknown>>>();
  /** Bumped by clearSessions, so a run that started before doesn't store its old session. */
  private readonly generations = new Map<string, number>();
  private readonly query: QueryFn;
  private readonly throttleMs: number;
  readonly reader: ConversationReader;

  constructor(
    private readonly ctx: ServerContext,
    private readonly approvals: ApprovalService,
    private readonly mcp: McpStore,
    opts: RunnerOptions = {},
  ) {
    this.query = opts.query ?? (sdkQuery as QueryFn);
    this.throttleMs = opts.streamThrottleMs ?? 50;
    this.reader = new ConversationReader(ctx);
    approvals.setRunLocator((runId) => {
      const run = this.runs.get(runId);
      return run ? { channelId: run.channelId, threadRootId: run.threadRootId, userId: run.userId } : undefined;
    });
  }

  activeRuns(): number {
    return this.runs.size;
  }

  /** Is this agent running in this conversation right now? */
  isRunning(agentId: string): boolean {
    return [...this.runs.values()].some((r) => r.agentId === agentId);
  }

  stopAgent(agentId: string): void {
    for (const run of this.runs.values()) if (run.agentId === agentId) this.abort(run);
  }

  /**
   * Work on an agent's environment (delete, reset, stop) without a run racing it:
   * stops its runs, waits for launches in progress, and makes runs that start
   * meanwhile wait until fn is done (they then check that the agent still exists).
   */
  async hold<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.holds.get(agentId);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    this.holds.set(agentId, held);
    try {
      if (prev) await prev;
      this.stopAgent(agentId);
      await Promise.allSettled([...(this.launching.get(agentId) ?? [])]);
      return await fn();
    } finally {
      if (this.holds.get(agentId) === held) this.holds.delete(agentId);
      release();
    }
  }

  private generation(agentId: string): number {
    return this.generations.get(agentId) ?? 0;
  }

  /** Stop the run writing this reply. Returns false if no run is writing it. */
  stopMessage(messageId: string): boolean {
    const run = [...this.runs.values()].find((r) => r.replyMessageId === messageId);
    if (!run) return false;
    this.abort(run);
    // Answer the stop request right away; the run's own finish keeps the status.
    this.ctx.messages.updateMessage(messageId, { text: run.text, status: "stopped" });
    return true;
  }

  /** Abort everything and wait (bounded) for runs to store their results. */
  async shutdown(timeoutMs = 5000): Promise<void> {
    for (const run of this.runs.values()) this.abort(run);
    const all = Promise.allSettled([...this.pending]);
    await Promise.race([all, new Promise((r) => setTimeout(r, timeoutMs).unref?.())]);
  }

  private abort(run: ActiveRun): void {
    run.stopped = true;
    run.controller.abort();
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise)).catch(() => undefined);
    return promise;
  }

  /** Run fn after earlier work with the same key finished. */
  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    const settled = next.catch(() => undefined);
    this.locks.set(key, settled);
    void settled.then(() => {
      if (this.locks.get(key) === settled) this.locks.delete(key);
    });
    return next;
  }

  // ---------------------------------------------------------------- status

  private setStatus(agentId: string, status: AgentStatus): void {
    try {
      const agent = this.ctx.agents.update(agentId, { status });
      this.ctx.hub.broadcastEach((userId) =>
        this.ctx.agents.isVisibleTo(agent, userId) ? { type: "agent.status", agentId, status } : null,
      );
    } catch {
      // The agent was deleted while it worked.
    }
  }

  private bump(agentId: string, delta: 1 | -1): void {
    const n = Math.max(0, (this.perAgent.get(agentId) ?? 0) + delta);
    if (n) this.perAgent.set(agentId, n);
    else this.perAgent.delete(agentId);
    if (delta === 1 && n === 1) this.setStatus(agentId, "working");
    if (delta === -1 && n === 0) this.setStatus(agentId, "idle");
  }

  // ---------------------------------------------------------------- sessions

  getSession(agentId: string, channelId: string, threadRootId: string | null): string | null {
    return (
      this.ctx.db.get<{ claude_session_id: string }>(
        "SELECT claude_session_id FROM agent_conversations WHERE agent_id = ? AND channel_id = ? AND thread_root_id = ?",
        agentId,
        channelId,
        threadRootId ?? "",
      )?.claude_session_id ?? null
    );
  }

  private saveSession(agentId: string, channelId: string, threadRootId: string | null, sessionId: string | null): void {
    if (!sessionId) {
      this.ctx.db.run(
        "DELETE FROM agent_conversations WHERE agent_id = ? AND channel_id = ? AND thread_root_id = ?",
        agentId,
        channelId,
        threadRootId ?? "",
      );
      return;
    }
    this.ctx.db.run(
      `INSERT INTO agent_conversations (agent_id, channel_id, thread_root_id, claude_session_id, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, channel_id, thread_root_id) DO UPDATE SET claude_session_id = excluded.claude_session_id, updated_at = excluded.updated_at`,
      agentId,
      channelId,
      threadRootId ?? "",
      sessionId,
      nowIso(),
    );
  }

  private externalSessionKey(agentId: string, conversationKey: string): string {
    return `agentSession:${agentId}:${conversationKey}`;
  }

  /** Forget every Claude session of an agent (its environment was reset or changed). */
  clearSessions(agentId: string): void {
    this.generations.set(agentId, this.generation(agentId) + 1);
    this.ctx.db.run("DELETE FROM agent_conversations WHERE agent_id = ?", agentId);
    this.ctx.db.run("DELETE FROM settings WHERE key LIKE ? ESCAPE '\\'", `agentSession:${agentId.replace(/[%_\\]/g, "\\$&")}:%`);
  }

  /** The last reply the stored session saw: newer messages are what's new for it. */
  private seenUpto(agentId: string, channelId: string, threadRootId: string | null, exceptRunId: string): string | null {
    return (
      this.ctx.db.get<{ reply_message_id: string }>(
        `SELECT reply_message_id FROM agent_runs
         WHERE agent_id = ? AND channel_id = ? AND COALESCE(thread_root_id, '') = ? AND id != ?
           AND reply_message_id IS NOT NULL AND status IN ('complete', 'error', 'stopped')
         ORDER BY id DESC LIMIT 1`,
        agentId,
        channelId,
        threadRootId ?? "",
        exceptRunId,
      )?.reply_message_id ?? null
    );
  }

  // ---------------------------------------------------------------- workspace runs

  /** Answer in a workspace conversation. Resolves with the final reply message (null if it couldn't start). */
  runWorkspace(agent: Agent, req: WorkspaceRun): Promise<Message | null> {
    return this.track(this.workspaceRun(agent, req));
  }

  private async workspaceRun(agent: Agent, req: WorkspaceRun): Promise<Message | null> {
    const channel = this.ctx.channels.getRow(req.channelId);
    if (!channel) return null;
    const runId = newId();
    const generation = this.generation(agent.id);
    const reply = this.ctx.messages.createAgentMessage(channel.id, agent.id, req.threadRootId, "streaming", "", { runId });
    this.ctx.db.run(
      `INSERT INTO agent_runs (id, agent_id, channel_id, thread_root_id, trigger_message_id, reply_message_id, status, started_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`,
      runId,
      agent.id,
      channel.id,
      req.threadRootId,
      req.triggerMessageId,
      reply.id,
      nowIso(),
    );
    const run: ActiveRun = {
      runId,
      agentId: agent.id,
      controller: new AbortController(),
      channelId: channel.id,
      threadRootId: req.threadRootId,
      userId: req.userId,
      replyMessageId: reply.id,
      text: "",
      activity: [],
      stopped: false,
      posts: 0,
    };
    this.runs.set(runId, run);
    this.bump(agent.id, 1);

    let buffer = "";
    let timer: NodeJS.Timeout | null = null;
    const flush = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (buffer) this.ctx.messages.broadcastStream(channel.id, reply.id, buffer);
      buffer = "";
    };

    let result: ExecResult;
    try {
      const params = (resume: string | null): ExecParams => ({
        agent,
        runId,
        userId: req.userId,
        model: agent.model || this.ctx.settings.defaultModel() || DEFAULT_MODEL,
        resume,
        controller: run.controller,
        surface: { kind: "workspace" },
        channelId: channel.id,
        threadRootId: req.threadRootId,
        prompt: buildTurnPrompt(this.reader, {
          agent,
          channel,
          threadRootId: req.threadRootId,
          triggerMessageId: req.triggerMessageId,
          seenUptoId: resume ? this.seenUpto(agent.id, channel.id, req.threadRootId, runId) : null,
          replyMessageId: reply.id,
          handoff: req.handoff,
        }),
        onDelta: (delta) => {
          run.text += delta;
          buffer += delta;
          timer ??= setTimeout(flush, this.throttleMs);
        },
        onActivity: (a) => {
          run.activity.push(a);
          this.ctx.messages.broadcastActivity(channel.id, reply.id, agent.id, a);
        },
        onPost: (message) => {
          run.posts++;
          req.onAgentMessage?.(message);
        },
      });
      const session = this.getSession(agent.id, channel.id, req.threadRootId);
      result = await this.exec(params(session));
      if (result.resumeFailed) {
        this.ctx.log.info(`Could not resume the Claude session of @${agent.handle}; starting a new one.`);
        flush();
        run.text = "";
        this.saveSession(agent.id, channel.id, req.threadRootId, null);
        result = await this.exec(params(null));
      }
    } catch (err) {
      this.ctx.log.error(`Run of @${agent.handle} failed:`, err);
      result = { status: "error", text: run.text, sessionId: null, durationMs: 0, error: FRIENDLY.generic(), notStarted: true };
    } finally {
      flush();
      this.runs.delete(runId);
    }

    const status: RunStatus = run.stopped ? "stopped" : result.status;
    let text = result.text.trim();
    if (!text && status === "complete") text = run.posts ? "Done." : "(no reply)";
    if (!text && status === "error") text = result.error ?? FRIENDLY.generic();
    let final: Message | null = null;
    try {
      final = this.ctx.messages.updateMessage(reply.id, {
        text,
        status,
        metadata: {
          runId,
          activity: run.activity.slice(-MAX_STORED_ACTIVITY),
          costUsd: result.costUsd,
          durationMs: result.durationMs,
          ...(status === "error" && result.error ? { error: result.error } : {}),
        },
      });
    } catch (err) {
      this.ctx.log.warn("Could not store the agent's reply:", err);
    }
    this.ctx.db.run(
      "UPDATE agent_runs SET status = ?, finished_at = ?, cost_usd = ?, error = ? WHERE id = ?",
      result.notStarted ? "failed" : status,
      nowIso(),
      result.costUsd ?? null,
      result.error ?? null,
      runId,
    );
    if (!result.notStarted && result.sessionId && this.ctx.agents.get(agent.id) && this.generation(agent.id) === generation) {
      this.saveSession(agent.id, channel.id, req.threadRootId, result.sessionId);
    }
    this.bump(agent.id, -1);
    if (final && status === "complete") req.onAgentMessage?.(final);
    return final;
  }

  // ---------------------------------------------------------------- external runs

  runExternal(req: ExternalRequest): Promise<ExternalResult> {
    const agent = this.ctx.agents.get(req.agentId);
    if (!agent) return Promise.reject(new Error("This AI employee no longer exists."));
    return this.track(this.serialize(`${agent.id}|${req.conversationKey}`, () => this.externalRun(agent, req)));
  }

  private async externalRun(agent: Agent, req: ExternalRequest): Promise<ExternalResult> {
    const runId = newId();
    const generation = this.generation(agent.id);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (req.signal?.aborted) controller.abort();
    req.signal?.addEventListener("abort", onAbort, { once: true });
    const run: ActiveRun = {
      runId,
      agentId: agent.id,
      controller,
      channelId: null,
      threadRootId: null,
      userId: null,
      replyMessageId: null,
      text: "",
      activity: [],
      stopped: false,
      posts: 0,
    };
    this.ctx.db.run(
      "INSERT INTO agent_runs (id, agent_id, channel_id, status, started_at) VALUES (?, ?, ?, 'running', ?)",
      runId,
      agent.id,
      req.conversationKey,
      nowIso(),
    );
    this.runs.set(runId, run);
    this.bump(agent.id, 1);
    const key = this.externalSessionKey(agent.id, req.conversationKey);
    let result: ExecResult;
    try {
      const params = (resume: string | null): ExecParams => ({
        agent,
        runId,
        userId: null,
        prompt: req.prompt,
        model: req.model || agent.model || DEFAULT_MODEL,
        resume,
        controller,
        surface: { kind: "external", platform: req.author.platform, formatting: req.formatting },
        channelId: null,
        threadRootId: null,
        noTools: req.noTools,
        outsideChat: req.source !== "phone",
        onDelta: (delta) => {
          run.text += delta;
          req.onDelta?.(delta);
        },
        onActivity: (a) => {
          run.activity.push(a);
          req.onActivity?.(a);
        },
      });
      result = await this.exec(params(this.ctx.settings.getValue<string | null>(key, null)));
      if (result.resumeFailed) {
        this.ctx.settings.setValue(key, null);
        run.text = "";
        result = await this.exec(params(null));
      }
    } finally {
      req.signal?.removeEventListener("abort", onAbort);
      this.runs.delete(runId);
      this.bump(agent.id, -1);
    }
    const status: RunStatus = run.stopped || controller.signal.aborted ? "stopped" : result.status;
    this.ctx.db.run(
      "UPDATE agent_runs SET status = ?, finished_at = ?, cost_usd = ?, error = ? WHERE id = ?",
      result.notStarted ? "failed" : status,
      nowIso(),
      result.costUsd ?? null,
      result.error ?? null,
      runId,
    );
    if (!result.notStarted && result.sessionId && this.ctx.agents.get(agent.id) && this.generation(agent.id) === generation) {
      this.ctx.settings.setValue(key, result.sessionId);
    }
    const text = result.text.trim() || (status === "error" ? (result.error ?? FRIENDLY.generic()) : "");
    return { text, costUsd: result.costUsd };
  }

  // ---------------------------------------------------------------- one Claude Code run

  private blockedReason(agent: Agent, toolName: string): string | null {
    const c = agent.capabilities;
    if (!c.shell && SHELL_TOOLS.includes(toolName)) return "Running commands and changing files is turned off for this AI employee.";
    if (!c.web && WEB_TOOLS.includes(toolName)) return "Web access is turned off for this AI employee.";
    if (!c.desktop && toolName.startsWith("mcp__") && DESKTOP_NAME.test(toolName.split("__")[1] ?? "")) {
      return "The desktop is turned off for this AI employee.";
    }
    return null;
  }

  /**
   * For a sandboxed local agent: why this tool call needs a person's approval, or null.
   * Deny by default: only file tools inside the agent's folder, sandboxed shell commands,
   * the web tools, MCP tools and the to-do list go ahead on their own.
   */
  private sandboxAsk(
    toolName: string,
    input: Record<string, unknown>,
    blockedPath: string | undefined,
    workDir: string,
    pathOpts: PathOptions,
  ): { title: string; detail: string } | null {
    const label = describeToolUse(toolName, input).label;
    if (blockedPath) return { title: `${label} (outside its folder: ${blockedPath})`, detail: blockedPath };
    if (FILE_TOOLS.has(toolName)) {
      const outside = pathOutside(toolName, input, workDir, pathOpts);
      return outside ? { title: `${label} (outside its folder: ${outside})`, detail: outside } : null;
    }
    if (toolName === "Bash") {
      return input.dangerouslyDisableSandbox ? { title: `${label} (without the sandbox)`, detail: "" } : null;
    }
    if (SANDBOX_SAFE_TOOLS.has(toolName) || toolName.startsWith("mcp__")) return null;
    const host = typeof input.host === "string" ? input.host : "";
    return { title: host ? `${toolName}: ${host}` : toolName, detail: host || JSON.stringify(input).slice(0, 500) };
  }

  private async exec(p: ExecParams): Promise<ExecResult> {
    const started = Date.now();
    const { agent } = p;
    const done = (r: Omit<ExecResult, "durationMs">): ExecResult => ({ ...r, durationMs: Date.now() - started });
    if (p.controller.signal.aborted) return done({ status: "stopped", text: "", sessionId: null, notStarted: true });

    const realKey = this.ctx.settings.anthropicApiKey();
    if (!realKey) return done({ status: "error", text: "", sessionId: null, error: FRIENDLY.noKey, notStarted: true });

    // The environment is being deleted or reset: wait, then make sure the agent still exists.
    for (let held = this.holds.get(agent.id); held; held = this.holds.get(agent.id)) await held;
    if (p.controller.signal.aborted || !this.ctx.agents.get(agent.id)) return done({ status: "stopped", text: "", sessionId: null, notStarted: true });

    let launch: ClaudeLaunch;
    try {
      if (!this.ctx.runtimes) throw new Error("No environment manager is loaded.");
      const launching = this.ctx.runtimes.launch({ agent, userId: p.userId, runId: p.runId, surface: p.surface.kind });
      const set = this.launching.get(agent.id) ?? new Set<Promise<unknown>>();
      this.launching.set(agent.id, set.add(launching));
      try {
        launch = await launching;
      } finally {
        set.delete(launching);
        if (!set.size && this.launching.get(agent.id) === set) this.launching.delete(agent.id);
      }
    } catch (err) {
      const dockerDown = agent.runtime === "docker" && this.ctx.runtimes && !this.ctx.runtimes.dockerAvailable();
      this.ctx.log.warn(`Could not launch @${agent.handle}:`, err);
      return done({
        status: "error",
        text: "",
        sessionId: null,
        error: dockerDown ? FRIENDLY.docker : FRIENDLY.runtime((err as Error).message || "unknown error"),
        notStarted: true,
      });
    }
    if (p.controller.signal.aborted) {
      launch.release();
      return done({ status: "stopped", text: "", sessionId: null, notStarted: true });
    }

    let text = "";
    let sessionId: string | null = null;
    let sawOutput = false;
    let streamed = false;
    let separator = false;
    let lastThinking = false;
    let assistantError: string | undefined;
    let resultMsg: Extract<SDKMessage, { type: "result" }> | undefined;
    const emit = (delta: string) => {
      if (!delta) return;
      if (separator && text) {
        text += "\n\n";
        p.onDelta("\n\n");
      }
      separator = false;
      text += delta;
      sawOutput = true;
      p.onDelta(delta);
    };
    const addActivity = (a: AgentActivity) => {
      lastThinking = a.kind === "thinking";
      sawOutput = true;
      p.onActivity(a);
    };

    try {
      const tc: ToolContext = {
        ctx: this.ctx,
        agent,
        runId: p.runId,
        userId: p.userId,
        channelId: p.channelId,
        threadRootId: p.threadRootId,
        outsideChat: p.outsideChat,
        approvals: this.approvals,
        reader: this.reader,
        signal: p.controller.signal,
        onPost: p.onPost,
        onActivity: addActivity,
      };
      const openbot = openbotMcpServer(tc);
      const mcpServers: Record<string, McpServerConfig> = {};
      for (const [name, config] of Object.entries(launch.mcpServers)) {
        if (!agent.capabilities.desktop && DESKTOP_NAME.test(name)) continue;
        mcpServers[name] = config as McpServerConfig;
      }
      for (const [name, config] of Object.entries(this.mcp.sdkConfigs(agent.id))) {
        if (name in mcpServers) this.ctx.log.warn(`MCP connection "${name}" of @${agent.handle} clashes with a built-in one; skipped.`);
        else mcpServers[name] = config;
      }
      mcpServers.openbot = openbot.server;
      if (p.noTools) for (const name of Object.keys(mcpServers)) delete mcpServers[name];

      const env: Record<string, string> = { ...launch.env, CLAUDE_AGENT_SDK_CLIENT_APP: `openbot/${this.ctx.version}` };
      // The real key must never reach an agent environment.
      for (const [k, v] of Object.entries(env)) {
        if (v === realKey) {
          this.ctx.log.error(`The runtime passed the Anthropic API key in ${k}; removed it.`);
          delete env[k];
        }
      }

      const c = agent.capabilities;
      const builtins = p.noTools ? [] : [...READ_TOOLS, ...(c.shell ? SHELL_TOOLS : []), ...(c.web ? WEB_TOOLS : [])];
      const disallowed = p.noTools ? [...READ_TOOLS, ...SHELL_TOOLS, ...WEB_TOOLS] : [...(c.shell ? [] : SHELL_TOOLS), ...(c.web ? [] : WEB_TOOLS)];
      const inContainer = agent.runtime === "docker";
      const pathOpts: PathOptions = {
        cwd: launch.cwd,
        home: inContainer ? launch.env.HOME : undefined,
        pathModule: inContainer ? path.posix : path,
        realpath: !inContainer,
      };
      // Claude Code's own files: session transcripts of every conversation, including private workspace ones.
      const claudeHome = launch.env.CLAUDE_CONFIG_DIR ?? (launch.env.HOME ? pathOpts.pathModule!.join(launch.env.HOME, ".claude") : null);
      const claudeData = claudeHome ? [claudeHome, `${claudeHome}.json`] : [];
      const sandboxed = agent.runtime === "local" && !c.fullAccess;
      const canUseTool: CanUseTool = async (toolName, input, opts) => {
        if (p.noTools) return { behavior: "deny", message: "No tools are available in this conversation." };
        const blocked = this.blockedReason(agent, toolName);
        if (blocked) return { behavior: "deny", message: blocked };
        if (p.surface.kind === "external" && claudeData.length && touchesProtected(toolName, input, claudeData, pathOpts)) {
          return { behavior: "deny", message: "Claude Code's own files (other conversations) aren't available in outside chats." };
        }
        // Sandboxed local agents: anything that isn't known to stay in its folder needs a person's approval.
        const ask = sandboxed ? this.sandboxAsk(toolName, input, opts.blockedPath, launch.cwd, pathOpts) : null;
        if (ask) {
          const outcome = await this.approvals.request({
            agentId: agent.id,
            userId: p.userId,
            channelId: p.channelId,
            threadRootId: p.threadRootId,
            runId: p.runId,
            kind: toolName,
            title: opts.title ?? ask.title,
            detail: typeof input.command === "string" ? input.command : ask.detail,
            signal: opts.signal,
          });
          if (outcome !== "approved") return { behavior: "deny", message: "The person didn't allow this. Don't retry it; explain what you wanted to do." };
        }
        return { behavior: "allow", updatedInput: input };
      };

      const maxTurns = this.ctx.settings.getValue<number | null>(MAX_TURNS_SETTING, null);
      const maxBudgetUsd = this.ctx.settings.getValue<number | null>(MAX_BUDGET_SETTING, null);
      const options: Options = {
        model: p.model,
        systemPrompt: {
          type: "preset",
          preset: "claude_code",
          append: buildSystemPrompt({
            agent,
            workspaceName: this.ctx.settings.workspaceName(),
            mode: this.ctx.config.mode,
            environment: launch.describe,
            surface: p.surface,
            tools: { sendMessage: Boolean(p.channelId), history: Boolean(p.channelId), call: !p.noTools && canCall(tc), approval: Boolean(p.channelId) },
          }),
        },
        cwd: launch.cwd,
        env,
        spawnClaudeCodeProcess: launch.spawn,
        ...(launch.executable ? { pathToClaudeCodeExecutable: launch.executable } : {}),
        ...(launch.sandbox ? { sandbox: launch.sandbox as SandboxSettings } : {}),
        mcpServers,
        settingSources: [],
        strictMcpConfig: true,
        tools: builtins,
        allowedTools: p.noTools ? [] : openbot.toolNames,
        disallowedTools: disallowed,
        permissionMode: "default",
        canUseTool,
        ...(typeof maxTurns === "number" && maxTurns > 0 ? { maxTurns } : {}),
        ...(typeof maxBudgetUsd === "number" && maxBudgetUsd > 0 ? { maxBudgetUsd } : {}),
        effort: agent.effort,
        thinking: { type: "adaptive" },
        includePartialMessages: true,
        ...(p.resume ? { resume: p.resume } : {}),
        abortController: p.controller,
        stderr: (data) => this.ctx.log.debug(`[claude @${agent.handle}] ${data.trimEnd()}`),
      };

      for await (const msg of this.query({ prompt: p.prompt, options })) {
        if ("session_id" in msg && typeof msg.session_id === "string" && msg.session_id) sessionId = msg.session_id;
        if (msg.type === "stream_event") {
          if (msg.parent_tool_use_id !== null) continue;
          const ev = msg.event;
          if (ev.type === "content_block_start") {
            if (ev.content_block.type === "text") separator = true;
            else if (ev.content_block.type === "thinking" && !lastThinking) addActivity(activity("thinking", "Thinking"));
          } else if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
            streamed = true;
            emit(ev.delta.text);
          }
        } else if (msg.type === "assistant") {
          if (msg.error) assistantError = msg.error;
          for (const block of msg.message.content) {
            if (block.type === "tool_use" || block.type === "server_tool_use") {
              addActivity(describeToolUse(block.name, block.input, launch.cwd));
            } else if (block.type === "text" && !streamed && msg.parent_tool_use_id === null) {
              separator = true;
              emit(block.text);
            }
          }
        } else if (msg.type === "result") {
          resultMsg = msg;
        }
      }
    } catch (err) {
      if (isAbort(err, p.controller.signal)) return done({ status: "stopped", text, sessionId });
      this.ctx.log.warn(`Claude Code run of @${agent.handle} failed:`, err);
      const failedResume = Boolean(p.resume) && !sawOutput;
      return done({ status: "error", text, sessionId, error: genericError((err as Error).message), resumeFailed: failedResume });
    } finally {
      try {
        launch.release();
      } catch (err) {
        this.ctx.log.warn("Releasing the launch failed:", err);
      }
    }

    if (p.controller.signal.aborted) return done({ status: "stopped", text, sessionId, costUsd: resultMsg?.total_cost_usd });
    if (!resultMsg) {
      return done({ status: "error", text, sessionId, error: FRIENDLY.generic("Claude Code ended without finishing."), resumeFailed: Boolean(p.resume) && !sawOutput });
    }
    const costUsd = resultMsg.total_cost_usd;
    if (resultMsg.subtype === "success" && !resultMsg.is_error) {
      return done({ status: "complete", text: text || resultMsg.result, sessionId, costUsd });
    }
    let error: string;
    if (resultMsg.subtype === "error_max_turns") error = FRIENDLY.maxTurns;
    else if (resultMsg.subtype === "error_max_budget_usd") error = FRIENDLY.maxBudget;
    else if (resultMsg.subtype === "success") {
      error = errorFromAssistant(assistantError) ?? errorFromStatus(resultMsg.api_error_status) ?? genericError(resultMsg.result.slice(0, 300));
    } else {
      error = errorFromAssistant(assistantError) ?? genericError(resultMsg.errors.join("; ").slice(0, 300) || undefined);
    }
    const resumeFailed = Boolean(p.resume) && !sawOutput && resultMsg.subtype === "error_during_execution";
    return done({ status: "error", text, sessionId, costUsd, error, resumeFailed });
  }
}
