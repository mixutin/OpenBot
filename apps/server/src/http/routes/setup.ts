/** Enterprise first-run setup: creates the owner and the starter workspace. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { startSession } from "../../auth/guards.js";
import type { ServerContext } from "../../context.js";
import { conflict } from "../../lib/errors.js";
import { setupEnterprise } from "../../setup/seed.js";
import { parse } from "../validate.js";
import { emailSchema, nameSchema, passwordSchema } from "./schemas.js";

const setupSchema = z.object({
  workspaceName: z.string({ error: "Enter a workspace name." }).trim().min(1, "Enter a workspace name.").max(80, "Workspace names can be up to 80 characters."),
  name: nameSchema,
  email: emailSchema,
  password: passwordSchema,
});

export function setupRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.post("/api/setup", async (request, reply) => {
    if (ctx.config.mode !== "enterprise") throw conflict("Setup is only needed in enterprise mode.", "not_enterprise");
    if (ctx.users.count() > 0) throw conflict("This workspace is already set up. Sign in instead.", "already_set_up");
    const body = parse(setupSchema, request.body);
    const owner = await setupEnterprise(ctx, body);
    startSession(ctx, request, reply, owner.id);
    return reply.code(201).send(ctx.users.toDto(owner, owner));
  });
}
