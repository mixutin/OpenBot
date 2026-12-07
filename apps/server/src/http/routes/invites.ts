/** Invite links: admins create/list/revoke; the invite page previews and accepts. */
import type { InvitePreview } from "@openbot/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { hashPassword } from "../../auth/crypto.js";
import { requireAdmin, startSession } from "../../auth/guards.js";
import { inviteToDto, invitePath } from "../../auth/invites.js";
import type { ServerContext } from "../../context.js";
import { badRequest, forbidden, gone, notFound } from "../../lib/errors.js";
import { joinDefaultChannels } from "../../setup/seed.js";
import { parse, OK } from "../validate.js";
import { emailSchema, idParam, nameSchema, passwordSchema } from "./schemas.js";

const createSchema = z.object({
  email: emailSchema.optional().or(z.literal("").transform(() => undefined)),
  role: z.enum(["member", "admin"], { error: 'Role must be "member" or "admin".' }).default("member"),
});

const acceptSchema = z.object({
  name: nameSchema,
  email: emailSchema.optional(),
  password: passwordSchema,
  handle: z.string().trim().min(1).max(40).optional(),
});

const tokenParam = z.object({ token: z.string().min(1).max(200) });

export function inviteRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/api/invites", async (request, reply) => {
    const admin = requireAdmin(request);
    const body = parse(createSchema, request.body);
    if (body.role === "admin" && admin.role !== "owner") throw forbidden("Only the workspace owner can invite admins.", "owner_only");
    if (body.email && ctx.users.getByEmail(body.email)) throw badRequest("Someone with this email is already in the workspace.", "email_taken");
    const { token, row } = ctx.invites.create({ email: body.email, role: body.role, createdBy: admin.id });
    return reply.code(201).send(inviteToDto(row, ctx.baseUrl(request) + invitePath(token)));
  });

  app.get("/api/invites", async (request) => {
    requireAdmin(request);
    return ctx.invites.list().map((row) => inviteToDto(row));
  });

  app.delete("/api/invites/:id", async (request) => {
    requireAdmin(request);
    const { id } = parse(idParam, request.params);
    if (!ctx.invites.revoke(id)) throw notFound("That invite doesn't exist anymore.", "invite_not_found");
    return OK;
  });

  app.get("/api/invites/token/:token", async (request): Promise<InvitePreview> => {
    const { token } = parse(tokenParam, request.params);
    const row = ctx.invites.findUsable(token);
    return { workspaceName: ctx.settings.workspaceName(), email: row.email, role: row.role, expiresAt: row.expires_at };
  });

  app.post("/api/invites/token/:token/accept", async (request, reply) => {
    const { token } = parse(tokenParam, request.params);
    const invite = ctx.invites.findUsable(token);
    const body = parse(acceptSchema, request.body);
    const email = invite.email ?? body.email;
    if (!email) throw badRequest("Enter your email address.");
    const passwordHash = await hashPassword(body.password);
    const user = ctx.db.transaction(() => {
      const created = ctx.users.create({ email, name: body.name, handle: body.handle, passwordHash, role: invite.role });
      if (!ctx.invites.markAccepted(invite.id, created.id)) throw gone("This invite link has already been used. Sign in, or ask an admin for a new link.", "invite_used");
      return created;
    });
    joinDefaultChannels(ctx, user.id);
    ctx.hub.broadcastEach((viewerId) => ({ type: "member.updated", member: { type: "user", user: ctx.users.toDto(user, ctx.users.get(viewerId)) } }));
    startSession(ctx, request, reply, user.id);
    return reply.code(201).send(ctx.users.toDto(user, user));
  });
}
