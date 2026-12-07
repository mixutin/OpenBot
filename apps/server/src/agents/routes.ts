/**
 * HTTP routes for AI employees: agents, their environment, MCP connections
 * and approvals (see the HTTP API table in docs/architecture.md).
 *
 * Permissions: everyone sees workspace-wide agents and their own private
 * ones. An agent is managed (edited, deleted, environment, MCP) by its owner,
 * and by admins when it is shared workspace-wide. Members create private
 * agents; only admins share agents with the whole workspace.
 */
import { EFFORT_LEVELS, type Agent, type AgentCapabilities, type AgentInput, type RuntimeInfo } from "@openbot/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth/guards.js";
import type { ServerContext } from "../context.js";
import { badRequest, forbidden, HttpError, notFound } from "../lib/errors.js";
import { idParam } from "../http/routes/schemas.js";
import { OK, parse } from "../http/validate.js";
import { isAdmin, type UserRow } from "../users/store.js";
import type { ApprovalService } from "./approvals.js";
import type { McpStore } from "./mcp.js";
import type { Orchestrator } from "./orchestrator.js";
import type { Runner } from "./runner.js";

const capabilitiesSchema = z
  .object({
    desktop: z.boolean(),
    web: z.boolean(),
    shell: z.boolean(),
    phone: z.boolean(),
    fullAccess: z.boolean(),
    sudo: z.boolean(),
  })
  .partial()
  .strict();

const agentFields = {
  name: z.string({ error: "Give the AI employee a name." }).trim().min(1, "Give the AI employee a name.").max(80, "Names can be up to 80 characters."),
  handle: z.string().trim().min(1).max(40).optional(),
  title: z.string().trim().max(120, "Titles can be up to 120 characters.").optional(),
  avatarColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Colors are hex codes like #4f46e5.")
    .optional(),
  visibility: z.enum(["private", "workspace"]).optional(),
  model: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[A-Za-z0-9._:@/[\]-]+$/, "That doesn't look like a model id.")
    .optional(),
  effort: z.enum(EFFORT_LEVELS).optional(),
  instructions: z.string().max(20_000, "Instructions can be up to 20,000 characters.").optional(),
  runtime: z.enum(["docker", "local"]).optional(),
  capabilities: capabilitiesSchema.optional(),
};
const createSchema = z.object(agentFields).strict();
const patchSchema = z.object(agentFields).partial().strict();

const envKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, "Environment variable names use letters, numbers and _.");
const headerKey = z.string().regex(/^[A-Za-z0-9-]{1,128}$/, "Header names use letters, numbers and dashes.");
const httpUrl = z
  .string()
  .trim()
  .max(2000)
  .refine((v) => {
    try {
      return ["http:", "https:"].includes(new URL(v).protocol);
    } catch {
      return false;
    }
  }, "Enter a full URL that starts with https://.");
const mcpFields = {
  name: z
    .string({ error: "Give the connection a name." })
    .trim()
    .regex(/^[A-Za-z0-9_-]{1,40}$/, "Connection names use up to 40 letters, numbers, dashes and underscores."),
  transport: z.enum(["stdio", "http", "sse"]),
  command: z.string().trim().min(1).max(500).optional(),
  args: z.array(z.string().max(1000)).max(50).optional(),
  env: z.record(envKey, z.string().max(8000)).optional(),
  url: httpUrl.optional(),
  headers: z.record(headerKey, z.string().max(8000)).optional(),
  enabled: z.boolean().optional(),
};
const mcpCreateSchema = z
  .object(mcpFields)
  .strict()
  .superRefine((v, c) => {
    if (v.transport === "stdio" && !v.command) c.addIssue({ code: "custom", path: ["command"], message: "Enter the command that starts the MCP server." });
    if (v.transport !== "stdio" && !v.url) c.addIssue({ code: "custom", path: ["url"], message: "Enter the MCP server's URL." });
  });
const mcpPatchSchema = z.object(mcpFields).partial().strict();
const mcpParams = z.object({ id: z.string().min(1).max(128), mcpId: z.string().min(1).max(128) });
const runtimeAction = z.object({ id: z.string().min(1).max(128), action: z.enum(["start", "stop", "reset"]) });

/** The web sends { decision }; { approve } is accepted too. */
const decisionSchema = z.union([
  z.object({ decision: z.enum(["allow", "deny"]) }).transform((v) => v.decision === "allow"),
  z.object({ approve: z.boolean() }).transform((v) => v.approve),
]);

export interface AgentRouteServices {
  mcp: McpStore;
  runner: Runner;
  approvals: ApprovalService;
  orchestrator: Pick<Orchestrator, "cancelAgent">;
}

export function agentRoutes(app: FastifyInstance, ctx: ServerContext, { mcp, runner, approvals, orchestrator }: AgentRouteServices): void {
  const visible = (id: string, me: UserRow): Agent => {
    const agent = ctx.agents.get(id);
    if (!agent || !ctx.agents.isVisibleTo(agent, me.id)) throw notFound("This AI employee doesn't exist or isn't shared with you.", "agent_not_found");
    return agent;
  };
  const canManage = (agent: Agent, me: UserRow) => agent.ownerId === me.id || (isAdmin(me) && agent.visibility === "workspace");
  const managed = (id: string, me: UserRow): Agent => {
    const agent = visible(id, me);
    if (!canManage(agent, me)) throw forbidden("Only this AI employee's owner or a workspace admin can change it.", "cannot_manage_agent");
    return agent;
  };

  /** Mode and runtime rules for capabilities. Returns the capabilities to store. */
  const checkSetup = (runtime: Agent["runtime"], caps: AgentCapabilities): AgentCapabilities => {
    const out = { ...caps };
    if (ctx.config.mode === "enterprise" && runtime === "local") {
      throw badRequest("In an enterprise workspace AI employees run in Docker containers. Choose the container environment.", "runtime_not_allowed");
    }
    if (out.fullAccess && (ctx.config.mode !== "individual" || runtime !== "local")) {
      throw forbidden("Full access to the computer is only available for local AI employees in the desktop app's individual mode.", "full_access_not_allowed");
    }
    if (out.sudo && !out.fullAccess) throw badRequest("sudo needs full access to the computer.", "sudo_needs_full_access");
    if (runtime !== "docker") out.desktop = false;
    return out;
  };

  const notifyAgent = (agent: Agent) => {
    ctx.hub.broadcastEach((userId) => (ctx.agents.isVisibleTo(agent, userId) ? { type: "member.updated", member: { type: "agent", agent } } : null));
  };
  const notifyStatus = (agent: Agent, runtime?: RuntimeInfo) => {
    ctx.hub.broadcastEach((userId) =>
      ctx.agents.isVisibleTo(agent, userId) ? { type: "agent.status", agentId: agent.id, status: agent.status, ...(runtime ? { runtime } : {}) } : null,
    );
  };
  const runtimeCall = async (fn: () => Promise<RuntimeInfo>): Promise<RuntimeInfo> => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(503, "runtime_unavailable", (err as Error).message || "The environment isn't available right now.");
    }
  };

  // ---- agents ---------------------------------------------------------------

  app.get("/api/agents", async (request) => {
    const me = requireUser(request);
    return ctx.agents.list(me.id);
  });

  app.post("/api/agents", async (request, reply) => {
    const me = requireUser(request);
    const input = parse(createSchema, request.body) as AgentInput;
    const runtime = input.runtime ?? (ctx.config.mode === "enterprise" || ctx.runtimes?.dockerAvailable() ? "docker" : "local");
    const capabilities = checkSetup(runtime, {
      desktop: runtime === "docker",
      web: true,
      shell: true,
      phone: false,
      ...input.capabilities,
    });
    // Members' agents start private; only admins share agents with everyone.
    const visibility = isAdmin(me) ? (input.visibility ?? (ctx.config.mode === "individual" ? "private" : "workspace")) : "private";
    const agent = ctx.agents.create({
      ...input,
      runtime,
      capabilities,
      visibility,
      model: input.model ?? ctx.settings.defaultModel(),
      ownerId: me.id,
    });
    notifyAgent(agent);
    return reply.code(201).send(agent);
  });

  app.get("/api/agents/:id", async (request) => {
    const me = requireUser(request);
    return visible(parse(idParam, request.params).id, me);
  });

  app.patch("/api/agents/:id", async (request) => {
    const me = requireUser(request);
    const current = managed(parse(idParam, request.params).id, me);
    const patch = parse(patchSchema, request.body) as Partial<AgentInput>;
    if (patch.visibility === "workspace" && current.visibility !== "workspace" && !isAdmin(me)) {
      throw forbidden("Only workspace admins can share an AI employee with everyone.", "cannot_share_agent");
    }
    const runtime = patch.runtime ?? current.runtime;
    const capabilities = checkSetup(runtime, { ...current.capabilities, ...patch.capabilities });
    const environmentChanged = runtime !== current.runtime || capabilities.fullAccess !== current.capabilities.fullAccess;
    if (environmentChanged) {
      // Claude sessions live in the old environment.
      runner.stopAgent(current.id);
      runner.clearSessions(current.id);
    }
    const agent = ctx.agents.update(current.id, { ...patch, runtime, capabilities });
    notifyAgent(agent);
    return agent;
  });

  app.delete("/api/agents/:id", async (request) => {
    const me = requireUser(request);
    const agent = managed(parse(idParam, request.params).id, me);
    orchestrator.cancelAgent(agent.id);
    approvals.expireForAgent(agent.id);
    const channelIds = ctx.db
      .all<{ channel_id: string }>("SELECT channel_id FROM channel_members WHERE member_type = 'agent' AND member_id = ?", agent.id)
      .map((r) => r.channel_id);
    // No run may start (or recreate the environment) while it is being removed.
    await runner.hold(agent.id, async () => {
      ctx.agents.softDelete(agent.id);
      orchestrator.cancelAgent(agent.id);
      try {
        await ctx.runtimes.destroy(agent.id);
      } catch (err) {
        ctx.log.warn(`Could not remove the environment of @${agent.handle}:`, err);
      }
      try {
        await ctx.connectors?.removeAll(agent.id);
      } catch (err) {
        ctx.log.warn(`Could not stop the connectors of @${agent.handle}:`, err);
      }
      runner.clearSessions(agent.id);
    });
    for (const id of channelIds) {
      const row = ctx.channels.getRow(id);
      if (row) ctx.channels.notifyUpdated(row);
    }
    notifyStatus({ ...agent, status: "stopped" });
    return OK;
  });

  // ---- environment -----------------------------------------------------------

  app.get("/api/agents/:id/runtime", async (request) => {
    const me = requireUser(request);
    const agent = visible(parse(idParam, request.params).id, me);
    return runtimeCall(() => ctx.runtimes.info(agent));
  });

  app.post("/api/agents/:id/runtime/:action", async (request) => {
    const me = requireUser(request);
    const { id, action } = parse(runtimeAction, request.params);
    const agent = managed(id, me);
    let info: RuntimeInfo;
    if (action === "start") {
      notifyStatus({ ...agent, status: "starting" });
      info = await runtimeCall(() => ctx.runtimes.ensure(agent));
    } else {
      // Queued follow-ups would start the environment again; runs that start meanwhile wait.
      orchestrator.cancelAgent(agent.id);
      info = await runner.hold(agent.id, async () => {
        if (action === "stop") return runtimeCall(() => ctx.runtimes.stop(agent));
        approvals.expireForAgent(agent.id);
        runner.clearSessions(agent.id);
        return runtimeCall(() => ctx.runtimes.reset(agent));
      });
    }
    const status = runner.isRunning(agent.id) ? "working" : info.state === "error" ? "error" : info.state === "running" ? "idle" : "stopped";
    const updated = ctx.agents.update(agent.id, { status });
    notifyStatus(updated, info);
    return info;
  });

  // ---- MCP connections -------------------------------------------------------

  app.get("/api/agents/:id/mcp", async (request) => {
    const me = requireUser(request);
    return mcp.list(managed(parse(idParam, request.params).id, me).id);
  });

  app.post("/api/agents/:id/mcp", async (request, reply) => {
    const me = requireUser(request);
    const agent = managed(parse(idParam, request.params).id, me);
    return reply.code(201).send(mcp.create(agent.id, parse(mcpCreateSchema, request.body)));
  });

  app.patch("/api/agents/:id/mcp/:mcpId", async (request) => {
    const me = requireUser(request);
    const { id, mcpId } = parse(mcpParams, request.params);
    const agent = managed(id, me);
    const patch = parse(mcpPatchSchema, request.body);
    const current = mcp.get(agent.id, mcpId);
    const transport = patch.transport ?? current.transport;
    if (transport === "stdio" && !(patch.command ?? current.command)) throw badRequest("Enter the command that starts the MCP server.");
    if (transport !== "stdio" && !(patch.url ?? current.url)) throw badRequest("Enter the MCP server's URL.");
    return mcp.update(agent.id, mcpId, patch);
  });

  app.delete("/api/agents/:id/mcp/:mcpId", async (request) => {
    const me = requireUser(request);
    const { id, mcpId } = parse(mcpParams, request.params);
    mcp.remove(managed(id, me).id, mcpId);
    return OK;
  });

  // ---- approvals -------------------------------------------------------------

  app.get("/api/approvals", async (request) => {
    const me = requireUser(request);
    return approvals.pendingFor(me);
  });

  app.post("/api/approvals/:id", async (request) => {
    const me = requireUser(request);
    const { id } = parse(idParam, request.params);
    const allow = parse(decisionSchema, request.body);
    return approvals.decide(id, me, allow);
  });
}
