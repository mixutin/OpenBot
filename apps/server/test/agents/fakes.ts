/** Fakes for the agents module: a RuntimeManager, a scripted SDK query() and a hub event recorder. */
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Agent, RuntimeInfo, ServerEvent } from "@openbot/shared";
import type { ClaudeLaunch, LaunchRequest, RuntimeManager } from "../../src/agents/contracts.js";
import { createAgentsExtension, type AgentServices } from "../../src/agents/index.js";
import type { ServerExtension } from "../../src/index.js";
import { startTestServer, type TestServer } from "../helpers.js";

export class FakeRuntimes implements RuntimeManager {
  launches: LaunchRequest[] = [];
  released = 0;
  destroyed: string[] = [];
  failLaunch: Error | null = null;
  docker = true;
  state: RuntimeInfo["state"] = "stopped";
  /** Working folder launches report (a real folder for tests of local agents). */
  cwd = "/home/agent/work";
  /** Extra variables launches report. */
  env: Record<string, string> = { HOME: "/home/agent" };

  dockerAvailable(): boolean {
    return this.docker;
  }
  async info(agent: Agent): Promise<RuntimeInfo> {
    return { kind: agent.runtime, state: this.state, desktop: agent.runtime === "docker" && this.state === "running" };
  }
  async ensure(agent: Agent): Promise<RuntimeInfo> {
    this.state = "running";
    return this.info(agent);
  }
  async stop(agent: Agent): Promise<RuntimeInfo> {
    this.state = "stopped";
    return this.info(agent);
  }
  async reset(agent: Agent): Promise<RuntimeInfo> {
    this.state = "missing";
    return this.info(agent);
  }
  async destroy(agentId: string): Promise<void> {
    this.destroyed.push(agentId);
  }
  async launch(req: LaunchRequest): Promise<ClaudeLaunch> {
    this.launches.push(req);
    if (this.failLaunch) throw this.failLaunch;
    return {
      spawn: () => {
        throw new Error("The fake runtime doesn't spawn processes.");
      },
      cwd: this.cwd,
      env: { ...this.env, ANTHROPIC_BASE_URL: "http://proxy.test/llm", ANTHROPIC_AUTH_TOKEN: `run-${req.runId}`, ANTHROPIC_API_KEY: "sk-real-test-key" },
      mcpServers: { desktop: { type: "stdio", command: "desktop-mcp" } },
      describe: "A test environment.",
      release: () => {
        this.released++;
      },
    };
  }
  async exec(): Promise<string> {
    return "";
  }
}

export interface QueryCall {
  prompt: string;
  options: Options;
}

/** A script produces the SDK messages of one query() call. */
export type Script = (call: QueryCall) => AsyncGenerator<SDKMessage, void>;

const sid = "11111111-2222-3333-4444-555555555555";

export function textEvents(text: string, sessionId = sid): SDKMessage[] {
  const chunks = text.match(/.{1,4}/gs) ?? [];
  return [
    { type: "system", subtype: "init", session_id: sessionId } as unknown as SDKMessage,
    { type: "stream_event", parent_tool_use_id: null, session_id: sessionId, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } } as unknown as SDKMessage,
    ...chunks.map(
      (c) =>
        ({ type: "stream_event", parent_tool_use_id: null, session_id: sessionId, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: c } } }) as unknown as SDKMessage,
    ),
  ];
}

export function toolUse(name: string, input: Record<string, unknown>, sessionId = sid): SDKMessage {
  return {
    type: "assistant",
    parent_tool_use_id: null,
    session_id: sessionId,
    message: { content: [{ type: "tool_use", id: `tu_${name}`, name, input }] },
  } as unknown as SDKMessage;
}

export function success(text: string, sessionId = sid, cost = 0.0123): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    result: text,
    total_cost_usd: cost,
    duration_ms: 10,
    num_turns: 1,
    session_id: sessionId,
  } as unknown as SDKMessage;
}

/** A script that streams `text`, optionally uses tools first, and succeeds. */
export function reply(text: string, opts: { tools?: [string, Record<string, unknown>][]; sessionId?: string } = {}): Script {
  return async function* () {
    for (const [name, input] of opts.tools ?? []) yield toolUse(name, input, opts.sessionId);
    for (const m of textEvents(text, opts.sessionId)) yield m;
    yield success(text, opts.sessionId);
  };
}

export class FakeQuery {
  calls: QueryCall[] = [];
  private scripts: Script[] = [];
  fallback: Script = reply("OK");

  push(...scripts: Script[]): this {
    this.scripts.push(...scripts);
    return this;
  }

  readonly fn = (params: { prompt: string; options?: Options }): AsyncIterable<SDKMessage> => {
    const call = { prompt: params.prompt, options: params.options ?? {} };
    this.calls.push(call);
    const script = this.scripts.shift() ?? this.fallback;
    return script(call);
  };
}

export interface AgentTestServer extends TestServer {
  runtimes: FakeRuntimes;
  query: FakeQuery;
  services: AgentServices;
  events: ServerEvent[];
  /** Wait until the orchestrator has nothing running or queued. */
  settle(): Promise<void>;
}

export async function startAgentServer(opts: { mode?: "individual" | "enterprise"; apiKey?: string | null } = {}): Promise<AgentTestServer> {
  const runtimes = new FakeRuntimes();
  const query = new FakeQuery();
  let services: AgentServices | undefined;
  const runtimeExtension: ServerExtension = (ctx) => {
    ctx.runtimes = runtimes;
  };
  const s = (await startTestServer({
    mode: opts.mode ?? "enterprise",
    config: opts.apiKey === null ? {} : { anthropicApiKey: opts.apiKey ?? "sk-real-test-key" },
    extensions: [runtimeExtension, createAgentsExtension({ query: query.fn, streamThrottleMs: 5, onReady: (x) => (services = x) })],
  })) as AgentTestServer;
  s.runtimes = runtimes;
  s.query = query;
  s.services = services!;
  s.events = [];
  const hub = s.context.hub;
  const record = (ev: ServerEvent) => s.events.push(ev);
  // toChannel and broadcast go through toUsers.
  const toUsers = hub.toUsers.bind(hub);
  hub.toUsers = (ids, event) => {
    record(event);
    toUsers(ids, event);
  };
  const broadcastEach = hub.broadcastEach.bind(hub);
  hub.broadcastEach = (build) => {
    // Record the event once, as the first person who receives it sees it.
    for (const u of s.context.users.list()) {
      const ev = build(u.id);
      if (ev) {
        record(ev);
        break;
      }
    }
    broadcastEach(build);
  };
  s.settle = async () => {
    for (let i = 0; i < 3; i++) {
      await s.services.orchestrator.idle();
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return s;
}
