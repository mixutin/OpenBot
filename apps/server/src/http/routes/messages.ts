/** Message history, posting, edits, deletes and stopping agent replies. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUser } from "../../auth/guards.js";
import type { ServerContext } from "../../context.js";
import { MAX_PAGE_SIZE } from "../../chat/messages.js";
import { parse, OK } from "../validate.js";
import { idParam } from "./schemas.js";

const historyQuery = z.object({
  before: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE, `limit can be at most ${MAX_PAGE_SIZE}.`).optional(),
  thread: z.string().min(1).max(64).optional(),
});

const postSchema = z.object({
  text: z.string({ error: "Write a message before sending." }),
  threadRootId: z.string().min(1).max(64).nullish(),
});

const editSchema = z.object({ text: z.string({ error: "Write a message before saving." }) });

export function messageRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/api/channels/:id/messages", async (request) => {
    const me = requireUser(request);
    const { id } = parse(idParam, request.params);
    return ctx.messages.list(me, id, parse(historyQuery, request.query));
  });

  app.post("/api/channels/:id/messages", async (request, reply) => {
    const me = requireUser(request);
    const { id } = parse(idParam, request.params);
    return reply.code(201).send(ctx.messages.post(me, id, parse(postSchema, request.body)));
  });

  app.get("/api/messages/:id", async (request) => {
    const me = requireUser(request);
    return ctx.messages.getForViewer(me, parse(idParam, request.params).id);
  });

  app.patch("/api/messages/:id", async (request) => {
    const me = requireUser(request);
    const { id } = parse(idParam, request.params);
    return ctx.messages.edit(me, id, parse(editSchema, request.body).text);
  });

  app.delete("/api/messages/:id", async (request) => {
    const me = requireUser(request);
    ctx.messages.delete(me, parse(idParam, request.params).id);
    return OK;
  });

  app.post("/api/messages/:id/stop", async (request) => {
    const me = requireUser(request);
    return ctx.messages.stop(me, parse(idParam, request.params).id);
  });
}
