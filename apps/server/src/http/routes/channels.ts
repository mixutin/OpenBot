/** Channels, DMs and group chats: list, create, browse, manage, membership, read markers. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "../../auth/guards.js";
import type { ServerContext } from "../../context.js";
import { parse, OK } from "../validate.js";
import { idParam, memberRefSchema } from "./schemas.js";

const createSchema = z.object({
  kind: z.enum(["channel", "dm", "group"], { error: 'kind must be "channel", "dm" or "group".' }),
  name: z.string().max(100, "Names can be up to 80 characters.").optional(),
  topic: z.string().max(500, "Topics can be up to 500 characters.").optional(),
  isPrivate: z.boolean().optional(),
  members: z.array(memberRefSchema).max(500).optional(),
});

const patchSchema = z.object({
  name: z.string().max(100).optional(),
  topic: z.string().max(500, "Topics can be up to 500 characters.").optional(),
  isPrivate: z.boolean().optional(),
  archived: z.boolean().optional(),
});

const membersSchema = z.object({ members: z.array(memberRefSchema).min(1, "Pick at least one member to add.").max(500) });
const memberParams = z.object({ id: z.string().min(1), type: z.enum(["user", "agent"]), memberId: z.string().min(1) });
const readSchema = z.object({ messageId: z.string({ error: "messageId is required." }).min(1) });

export function channelRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/api/channels", async (request) => ctx.channels.listForUser(requireUser(request)));

  app.get("/api/channels/browse", async (request) => ctx.channels.browse(requireUser(request)));

  app.post("/api/channels", async (request, reply) => {
    const me = requireUser(request);
    const { channel, created } = ctx.channels.create(me, parse(createSchema, request.body));
    return reply.code(created ? 201 : 200).send(channel);
  });

  app.get("/api/channels/:id", async (request) => {
    const me = requireUser(request);
    const { id } = parse(idParam, request.params);
    return ctx.channels.toDto(ctx.channels.requireViewable(id, me), me.id);
  });

  app.patch("/api/channels/:id", async (request) => {
    const me = requireUser(request);
    const { id } = parse(idParam, request.params);
    return ctx.channels.update(me, id, parse(patchSchema, request.body));
  });

  app.post("/api/channels/:id/members", async (request) => {
    const me = requireUser(request);
    const { id } = parse(idParam, request.params);
    return ctx.channels.addMembers(me, id, parse(membersSchema, request.body).members);
  });

  app.delete("/api/channels/:id/members/:type/:memberId", async (request) => {
    const me = requireUser(request);
    const { id, type, memberId } = parse(memberParams, request.params);
    ctx.channels.removeMember(me, id, { type, id: memberId });
    return OK;
  });

  app.post("/api/channels/:id/join", async (request) => {
    const me = requireUser(request);
    return ctx.channels.join(me, parse(idParam, request.params).id);
  });

  app.post("/api/channels/:id/leave", async (request) => {
    const me = requireUser(request);
    ctx.channels.leave(me, parse(idParam, request.params).id);
    return OK;
  });

  app.post("/api/channels/:id/read", async (request) => {
    const me = requireUser(request);
    const { id } = parse(idParam, request.params);
    return ctx.channels.markRead(me, id, parse(readSchema, request.body).messageId);
  });
}
