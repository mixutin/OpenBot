/** GET /api/bootstrap: what the web app needs before rendering anything. */
import type { Bootstrap } from "@openbot/shared";
import type { FastifyInstance } from "fastify";
import type { ServerContext } from "../../context.js";

export function bootstrapRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/api/bootstrap", async (request): Promise<Bootstrap> => {
    const user = request.user;
    return {
      mode: ctx.config.mode,
      workspaceName: ctx.settings.workspaceName(),
      setupRequired: ctx.config.mode === "enterprise" && ctx.users.count() === 0,
      user: user ? ctx.users.toDto(user, user) : null,
      features: {
        docker: ctx.features.docker,
        phone: ctx.settings.phoneConfigured(),
        anthropicKey: Boolean(ctx.settings.anthropicApiKey()),
      },
      version: ctx.version,
    };
  });
}
