/** Builds the Fastify app: plugins, guards, error format, core routes and static web app. */
import fastifyCookie from "@fastify/cookie";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { registerGuards } from "../auth/guards.js";
import type { ServerContext } from "../context.js";
import { HttpError } from "../lib/errors.js";
import { realtimeRoutes } from "../realtime/routes.js";
import { authRoutes } from "./routes/auth.js";
import { bootstrapRoutes } from "./routes/bootstrap.js";
import { channelRoutes } from "./routes/channels.js";
import { inviteRoutes } from "./routes/invites.js";
import { messageRoutes } from "./routes/messages.js";
import { settingsRoutes } from "./routes/settings.js";
import { setupRoutes } from "./routes/setup.js";
import { usageRoutes } from "./routes/usage.js";
import { userRoutes } from "./routes/users.js";
import { registerSecurityHeaders } from "./security.js";
import { registerStatic } from "./static.js";

const FASTIFY_CODES: Record<string, string> = {
  FST_ERR_CTP_EMPTY_JSON_BODY: "invalid_json",
  FST_ERR_CTP_INVALID_JSON_BODY: "invalid_json",
  FST_ERR_CTP_BODY_TOO_LARGE: "body_too_large",
  FST_ERR_CTP_INVALID_MEDIA_TYPE: "unsupported_media_type",
};

export async function buildApp(ctx: ServerContext): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    trustProxy: ctx.config.trustProxy === "auto" ? (address: string) => ctx.proxyTrust.trusts(address) : ctx.config.trustProxy,
    bodyLimit: 1024 * 1024,
    routerOptions: { ignoreTrailingSlash: true },
  });

  await app.register(fastifyCookie);
  await app.register(fastifyWebsocket, { options: { maxPayload: 64 * 1024 } });

  app.setErrorHandler((error: FastifyError | HttpError | Error, request, reply) => {
    if (error instanceof HttpError) {
      return reply.code(error.status).send({ error: { code: error.code, message: error.message } });
    }
    const status = "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : 500;
    if (status < 500) {
      const code = ("code" in error && FASTIFY_CODES[String(error.code)]) || "invalid_request";
      const message = code === "invalid_json" ? "The request body isn't valid JSON." : error.message;
      return reply.code(status).send({ error: { code, message } });
    }
    ctx.log.error(`${request.method} ${request.routeOptions.url ?? "(no route)"} failed:`, error);
    return reply.code(500).send({ error: { code: "internal_error", message: "Something went wrong on the server. Check the server log for details." } });
  });

  app.addHook("onResponse", async (request, reply) => {
    // Log the route pattern, not the URL: URLs can contain invite and launch tokens.
    ctx.log.debug(`${request.method} ${request.routeOptions.url ?? request.url.split("?")[0]} ${reply.statusCode} ${Math.round(reply.elapsedTime)}ms`);
  });

  registerSecurityHeaders(app);
  registerGuards(app, ctx);

  bootstrapRoutes(app, ctx);
  authRoutes(app, ctx);
  setupRoutes(app, ctx);
  inviteRoutes(app, ctx);
  userRoutes(app, ctx);
  channelRoutes(app, ctx);
  messageRoutes(app, ctx);
  settingsRoutes(app, ctx);
  usageRoutes(app, ctx);
  realtimeRoutes(app, ctx);
  await registerStatic(app, ctx);

  return app;
}
