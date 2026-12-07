/**
 * Phone routes:
 *   GET  /api/calls                 admins: every call; members: their own
 *   POST /api/agents/:id/call       manual test call (admins, or the agent's owner calling themselves)
 *   GET  /api/settings/phone        admins: status, webhook URLs, call options (+ help texts)
 *   PATCH /api/settings/phone       admins: change call options (credentials go through PATCH /api/settings)
 *   POST /api/phone/twilio/voice    provider webhook: TwiML for a connected / incoming call
 *   POST /api/phone/twilio/status   provider webhook: call status changes
 *   POST /api/phone/twilio/action   provider webhook: relay session ended
 *   GET  /api/phone/relay           ConversationRelay WebSocket
 *
 * /api/phone/* is exempt from the CSRF header (the provider can't send it);
 * those routes are authenticated with the provider's signature, an HMAC in
 * the URL, and a one-time token for the WebSocket.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { requireAdmin, requireUser } from "../auth/guards.js";
import type { ServerContext } from "../context.js";
import { badRequest, forbidden, notFound } from "../lib/errors.js";
import { isAdmin } from "../users/store.js";
import { parse } from "../http/validate.js";
import { OPTIONS_HELP, optionsPatchSchema, writeOptions } from "./options.js";
import { PATHS, type PhoneServiceImpl, type WebhookResult } from "./service.js";

const callSchema = z.object({
  userId: z.string().trim().min(1, "Choose who to call.").max(40),
  reason: z.string().trim().min(1, "Say why the agent is calling.").max(500, "Keep the reason under 500 characters."),
  context: z.string().max(4000).optional(),
  channelId: z.string().max(40).optional(),
});

const listSchema = z.object({ limit: z.coerce.number().int().min(1).max(500).optional() });

type Query = Record<string, string | undefined>;

function formParams(body: unknown): Record<string, string> {
  if (typeof body === "string") return Object.fromEntries(new URLSearchParams(body));
  if (body && typeof body === "object") {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (typeof v === "string") out[k] = v;
      else if (Array.isArray(v) && typeof v[0] === "string") out[k] = v[0];
    }
    return out;
  }
  return {};
}

function sendTwiml(reply: FastifyReply, result: WebhookResult): FastifyReply {
  reply.code(result.status);
  if (!result.twiml) return reply.send("");
  return reply.type("text/xml; charset=utf-8").send(result.twiml);
}

export async function phoneRoutes(app: FastifyInstance, ctx: ServerContext, phone: PhoneServiceImpl): Promise<void> {
  const settingsView = () => ({ ...phone.status(), options: phone.options(), help: OPTIONS_HELP });

  app.get("/api/calls", async (request) => {
    const user = requireUser(request);
    const { limit } = parse(listSchema, request.query);
    return isAdmin(user) ? phone.listCalls(limit) : phone.listCallsForUser(user.id, limit);
  });

  app.post<{ Params: { id: string } }>("/api/agents/:id/call", async (request, reply) => {
    const user = requireUser(request);
    const agent = ctx.agents.get(request.params.id);
    if (!agent || !ctx.agents.isVisibleTo(agent, user.id)) throw notFound("That agent doesn't exist.", "agent_not_found");
    const body = parse(callSchema, request.body);
    if (!isAdmin(user)) {
      if (agent.ownerId !== user.id) throw forbidden("Only admins and the agent's owner can start a test call.", "not_agent_owner");
      if (body.userId !== user.id) throw forbidden("You can only have your own agent call you. Admins can call other members.", "call_self_only");
    }
    if (body.channelId) {
      if (!ctx.channels.getRow(body.channelId)) throw badRequest("That channel doesn't exist.", "channel_not_found");
      ctx.channels.requireMember(body.channelId, user);
    }
    const call = await phone.placeTestCall({ agentId: agent.id, userId: body.userId, reason: body.reason, context: body.context, channelId: body.channelId });
    return reply.code(201).send(call);
  });

  app.get("/api/settings/phone", async (request) => {
    requireAdmin(request);
    return settingsView();
  });

  app.patch("/api/settings/phone", async (request) => {
    requireAdmin(request);
    const patch = parse(optionsPatchSchema, request.body);
    if (patch.inboundAgentId && !ctx.agents.get(patch.inboundAgentId)) throw badRequest("That agent doesn't exist.", "agent_not_found");
    writeOptions(ctx.settings, patch);
    return settingsView();
  });

  // Provider webhooks post application/x-www-form-urlencoded bodies; parse them only in this scope.
  await app.register(async (scope) => {
    if (!scope.hasContentTypeParser("application/x-www-form-urlencoded")) {
      scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 64 * 1024 }, (_req, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(body as string)));
      });
    }

    const webhook =
      (handler: (url: string, query: Query, params: Record<string, string>, headers: FastifyRequest["headers"]) => WebhookResult) =>
      async (request: FastifyRequest, reply: FastifyReply) =>
        sendTwiml(reply, handler(request.url, request.query as Query, formParams(request.body), request.headers));

    scope.post(PATHS.voice, webhook((u, q, p, h) => phone.handleVoice(u, q, p, h)));
    scope.post(PATHS.status, webhook((u, q, p, h) => phone.handleStatus(u, q, p, h)));
    scope.post(PATHS.action, webhook((u, q, p, h) => phone.handleAction(u, q, p, h)));

    scope.get(
      PATHS.relay,
      {
        websocket: true,
        preValidation: async (request, reply) => {
          const res = phone.acceptRelay(request.url, request.query as Query, request.headers);
          if (!res.ok) return reply.code(res.status).send({ error: { code: "relay_rejected", message: res.message } });
          (request as FastifyRequest & { phoneCallId?: string }).phoneCallId = res.callId;
        },
      },
      (socket, request) => {
        phone.attachRelay((request as FastifyRequest & { phoneCallId?: string }).phoneCallId!, socket);
      },
    );
  });
}
