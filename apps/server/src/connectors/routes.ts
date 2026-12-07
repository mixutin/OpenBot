/** Connector routes: an agent's Discord/Telegram/Slack bots. Only the agent's owner, or an admin for a workspace agent, manages them. */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireUser } from "../auth/guards.js";
import type { ServerContext } from "../context.js";
import { parse, OK } from "../http/validate.js";
import { forbidden, notFound } from "../lib/errors.js";
import { isAdmin } from "../users/store.js";
import { createSchema, patchSchema } from "./schema.js";
import type { ConnectorService } from "./service.js";

const params = z.object({ id: z.string().min(1).max(64), connectorId: z.string().min(1).max(64).optional() });

export function connectorRoutes(app: FastifyInstance, ctx: ServerContext, service: ConnectorService): void {
  /** The agent from the URL, if the signed-in person may manage its connectors. */
  const manageable = (request: FastifyRequest) => {
    const user = requireUser(request);
    const { id, connectorId } = parse(params, request.params);
    const agent = ctx.agents.get(id);
    // Same rule as the agent routes: private agents are hidden from everyone but their owner,
    // and admins manage only workspace agents.
    if (!agent || !ctx.agents.isVisibleTo(agent, user.id)) throw notFound("Agent not found.");
    if (agent.ownerId !== user.id && !(isAdmin(user) && agent.visibility === "workspace")) {
      throw forbidden("Only the agent's owner or a workspace admin can manage its connectors.");
    }
    return { agent, connectorId: connectorId ?? "" };
  };

  app.get("/api/agents/:id/connectors", async (request) => {
    const { agent } = manageable(request);
    return service.list(agent.id);
  });

  app.post("/api/agents/:id/connectors", async (request, reply) => {
    const { agent } = manageable(request);
    const connector = await service.create(agent.id, parse(createSchema, request.body));
    return reply.code(201).send(connector);
  });

  app.patch("/api/agents/:id/connectors/:connectorId", async (request) => {
    const { agent, connectorId } = manageable(request);
    return service.update(agent.id, connectorId, parse(patchSchema, request.body));
  });

  app.delete("/api/agents/:id/connectors/:connectorId", async (request) => {
    const { agent, connectorId } = manageable(request);
    await service.remove(agent.id, connectorId);
    return OK;
  });
}
