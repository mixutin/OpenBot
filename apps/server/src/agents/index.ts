/**
 * The agents module: AI employee routes, the orchestrator (who answers),
 * the runner (Claude Code runs through the Agent SDK, ctx.runner), MCP
 * connections and approvals (ctx.approvals).
 */
import type { ServerExtension } from "../index.js";
import { nowIso } from "../db/index.js";
import { ApprovalService } from "./approvals.js";
import { McpStore } from "./mcp.js";
import { Orchestrator } from "./orchestrator.js";
import { agentRoutes } from "./routes.js";
import { Runner, type QueryFn } from "./runner.js";

export { ApprovalService, type ApprovalOutcome, type ApprovalRequest } from "./approvals.js";
export { buildSystemPrompt } from "./prompt.js";
export type { QueryFn } from "./runner.js";

declare module "../context.js" {
  interface ServerContext {
    /** Ask a person to approve something an agent wants to do (also used for sudo "ask"). */
    approvals: ApprovalService;
  }
}

export interface AgentServices {
  runner: Runner;
  orchestrator: Orchestrator;
  approvals: ApprovalService;
  mcp: McpStore;
}

export interface AgentsExtensionOptions {
  /** Replaces the SDK's query() (tests). */
  query?: QueryFn;
  streamThrottleMs?: number;
  /** Receives the module's services once created (tests). */
  onReady?: (services: AgentServices) => void;
}

export function createAgentsExtension(opts: AgentsExtensionOptions = {}): ServerExtension {
  return (ctx, app) => {
    // Replies and runs left over from a previous server process can't finish any more.
    ctx.db.run("UPDATE messages SET status = 'stopped' WHERE status = 'streaming' AND author_type = 'agent'");
    ctx.db.run("UPDATE agent_runs SET status = 'failed', finished_at = ?, error = 'The server stopped.' WHERE status = 'running'", nowIso());
    ctx.db.run("UPDATE agents SET status = 'idle' WHERE status IN ('working', 'starting') AND deleted_at IS NULL");

    const approvals = new ApprovalService(ctx);
    const mcp = new McpStore(ctx.db, ctx.secrets.derive("openbot:agent-mcp"));
    const runner = new Runner(ctx, approvals, mcp, { query: opts.query, streamThrottleMs: opts.streamThrottleMs });
    const orchestrator = new Orchestrator(ctx, runner);
    ctx.approvals = approvals;
    ctx.runner = runner;
    orchestrator.attach();
    agentRoutes(app, ctx, { mcp, runner, approvals, orchestrator });

    ctx.onClose(async () => {
      orchestrator.detach();
      approvals.close();
      await runner.shutdown();
    });
    opts.onReady?.({ runner, orchestrator, approvals, mcp });
  };
}

export const register: ServerExtension = createAgentsExtension();
