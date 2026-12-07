/** People directory, own profile and admin account changes. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { hashPassword, verifyPassword } from "../../auth/crypto.js";
import { requireAdmin, requireUser } from "../../auth/guards.js";
import type { ServerContext } from "../../context.js";
import { badRequest, forbidden, notFound } from "../../lib/errors.js";
import type { UserRow } from "../../users/store.js";
import { parse } from "../validate.js";
import { idParam, nameSchema, passwordSchema } from "./schemas.js";

const profileSchema = z.object({
  name: nameSchema.optional(),
  handle: z.string().trim().min(1).max(40).optional(),
  title: z.string().trim().max(80, "Titles can be up to 80 characters.").optional(),
  phone: z
    .string()
    .trim()
    .regex(/^(\+[1-9]\d{6,14})?$/, "Enter the phone number in international format, like +358401234567.")
    .optional(),
  avatarColor: z.string().regex(/^#[0-9a-fA-F]{6}$/, "Colors use the form #RRGGBB.").optional(),
  currentPassword: z.string().max(1000).optional(),
  newPassword: passwordSchema.optional(),
});

const adminPatchSchema = z.object({
  role: z.enum(["admin", "member"], { error: 'Role must be "admin" or "member".' }).optional(),
  disabled: z.boolean().optional(),
  title: z.string().trim().max(80).optional(),
});

export function userRoutes(app: FastifyInstance, ctx: ServerContext): void {
  /** Tell everyone about a changed person; phone numbers only go to the person and admins. */
  const announce = (user: UserRow) =>
    ctx.hub.broadcastEach((viewerId) => ({ type: "member.updated", member: { type: "user", user: ctx.users.toDto(user, ctx.users.get(viewerId)) } }));

  app.get("/api/users", async (request) => {
    const me = requireUser(request);
    return ctx.users.list().map((u) => ctx.users.toDto(u, me));
  });

  app.get("/api/users/me", async (request) => {
    const me = requireUser(request);
    return ctx.users.toDto(me, me);
  });

  app.patch("/api/users/me", async (request) => {
    const me = requireUser(request);
    const body = parse(profileSchema, request.body);
    if (body.newPassword !== undefined) {
      // The individual-mode owner never had a password, so only enterprise asks for the current one.
      if (ctx.config.mode === "enterprise") {
        if (!body.currentPassword || !(await verifyPassword(body.currentPassword, me.password_hash))) {
          throw badRequest("Your current password is incorrect.", "wrong_password");
        }
      }
      ctx.users.setPasswordHash(me.id, await hashPassword(body.newPassword));
      // Sign out other devices; keep this session.
      ctx.db.run("DELETE FROM auth_sessions WHERE user_id = ? AND id != ?", me.id, request.sessionId ?? "");
      ctx.hub.disconnectUserExcept(me.id, request.sessionId);
    }
    const updated = ctx.users.update(me.id, {
      name: body.name,
      handle: body.handle,
      title: body.title,
      phone: body.phone === undefined ? undefined : body.phone || null,
      avatarColor: body.avatarColor,
    });
    announce(updated);
    return ctx.users.toDto(updated, updated);
  });

  app.patch("/api/users/:id", async (request) => {
    const admin = requireAdmin(request);
    const { id } = parse(idParam, request.params);
    const body = parse(adminPatchSchema, request.body);
    const target = ctx.users.get(id);
    if (!target) throw notFound("That person doesn't exist.", "user_not_found");
    if (target.id === admin.id && (body.role !== undefined || body.disabled !== undefined)) {
      throw badRequest("You can't change your own role or deactivate yourself.", "cannot_change_self");
    }
    if (target.role === "owner") throw forbidden("The workspace owner's account can't be changed here.", "owner_protected");
    if (body.role !== undefined && admin.role !== "owner") throw forbidden("Only the workspace owner can change roles.", "owner_only");
    if (target.role === "admin" && admin.role !== "owner") throw forbidden("Only the workspace owner can change an admin's account.", "owner_only");
    const updated = ctx.users.update(id, { role: body.role, disabled: body.disabled, title: body.title });
    if (body.disabled) {
      ctx.sessions.deleteForUser(id);
      ctx.hub.disconnectUser(id, "Account deactivated");
    }
    announce(updated);
    return ctx.users.toDto(updated, admin);
  });
}
