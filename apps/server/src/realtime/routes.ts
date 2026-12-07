/** GET /api/ws: the realtime WebSocket (session cookie required, same origin only). */
import type { FastifyInstance } from "fastify";
import type { ServerContext } from "../context.js";
import { forbidden, unauthorized } from "../lib/errors.js";

/** Reject cross-site WebSocket hijacking: a browser Origin must match the Host (or publicUrl). */
function originAllowed(ctx: ServerContext, origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true; // non-browser clients
  try {
    const o = new URL(origin);
    if (ctx.config.publicUrl && o.origin === new URL(ctx.config.publicUrl).origin) return true;
    return o.host === host;
  } catch {
    return false;
  }
}

export function realtimeRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get(
    "/api/ws",
    {
      websocket: true,
      preValidation: async (request) => {
        if (!originAllowed(ctx, request.headers.origin, request.headers.host)) {
          throw forbidden("Realtime connections must come from the OpenBot web app.", "bad_origin");
        }
        if (!request.user) throw unauthorized("Sign in to connect.");
      },
    },
    (socket, request) => {
      const user = request.user!;
      ctx.hub.attach(ctx.users.toDto(user, user), socket, request.sessionId);
    },
  );
}
