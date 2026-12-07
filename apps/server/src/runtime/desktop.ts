/**
 * GET /api/agents/:id/desktop (WebSocket): the agent's noVNC stream, relayed
 * from websockify inside its container. Needs the session cookie, a
 * same-origin request and an agent the person can see. `?control=1` is
 * recorded in the log when the person takes control (the web client switches
 * noVNC's view-only mode; the VNC server itself doesn't distinguish).
 */
import type { Agent } from "@openbot/shared";
import type { FastifyInstance } from "fastify";
import WebSocket from "ws";
import { z } from "zod";
import type { ServerContext } from "../context.js";
import { forbidden, notFound, unauthorized } from "../lib/errors.js";
import type { Logger } from "../lib/logger.js";
import { parse } from "../http/validate.js";
import type { DesktopTarget } from "./docker.js";

const params = z.object({ id: z.string().min(1).max(64) });
const query = z.object({ control: z.enum(["0", "1", "true", "false"]).optional() });

/** Close codes in the 4000 range carry a reason the web client can show. */
const CLOSE_UNAVAILABLE = 4404;
const CLOSE_UPSTREAM = 4502;
/** Stop relaying to a browser that doesn't keep up. */
const MAX_BUFFERED = 16 * 1024 * 1024;

function originAllowed(ctx: ServerContext, origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true; // non-browser clients still need the session cookie
  try {
    const o = new URL(origin);
    if (ctx.config.publicUrl && o.origin === new URL(ctx.config.publicUrl).origin) return true;
    return o.host === host;
  } catch {
    return false;
  }
}

export interface DesktopDeps {
  log: Logger;
  target: (agent: Agent) => Promise<DesktopTarget | null>;
}

export function desktopRoutes(app: FastifyInstance, ctx: ServerContext, deps: DesktopDeps): void {
  app.get(
    "/api/agents/:id/desktop",
    {
      websocket: true,
      preValidation: async (request) => {
        if (!originAllowed(ctx, request.headers.origin, request.headers.host)) {
          throw forbidden("Desktop connections must come from the OpenBot web app.", "bad_origin");
        }
        const user = request.user;
        if (!user) throw unauthorized("Sign in to see this desktop.");
        const { id } = parse(params, request.params);
        const agent = ctx.agents.get(id);
        if (!agent || !ctx.agents.isVisibleTo(agent, user.id)) throw notFound("This AI employee doesn't exist.", "agent_not_found");
      },
    },
    async (socket, request) => {
      const user = request.user!;
      const { id } = parse(params, request.params);
      const { control } = parse(query, request.query);
      const agent = ctx.agents.get(id)!;
      const mode = control === "1" || control === "true" ? "control" : "view";

      let target: DesktopTarget | null = null;
      try {
        target = await deps.target(agent);
      } catch (err) {
        deps.log.warn(`Could not find the desktop of agent ${agent.handle}: ${(err as Error).message}`);
      }
      if (!target) {
        socket.close(CLOSE_UNAVAILABLE, "The desktop isn't running.");
        return;
      }
      deps.log.info(`${user.handle} opened the desktop of @${agent.handle} (${mode}).`);

      // The container's websockify asks for the agent's desktop password (Basic auth); the browser never sees it.
      const upstream = new WebSocket(`ws://${target.host}:${target.port}/websockify`, {
        perMessageDeflate: false,
        handshakeTimeout: 10_000,
        headers: target.headers,
      });
      const pending: Array<{ data: WebSocket.RawData; binary: boolean }> = [];
      let closed = false;
      const closeBoth = (code = 1000, reason = "") => {
        if (closed) return;
        closed = true;
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(code, reason);
        if (upstream.readyState === WebSocket.OPEN) upstream.close();
        else upstream.terminate();
      };

      socket.on("message", (data, binary) => {
        if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary });
        else if (pending.length < 256) pending.push({ data, binary });
      });
      upstream.on("open", () => {
        for (const m of pending.splice(0)) upstream.send(m.data, { binary: m.binary });
      });
      upstream.on("message", (data, binary) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (socket.bufferedAmount > MAX_BUFFERED) return closeBoth(1013, "Your connection is too slow for the desktop stream.");
        socket.send(data, { binary });
      });
      upstream.on("error", (err) => {
        deps.log.debug(`Desktop relay for @${agent.handle} failed: ${err.message}`);
        closeBoth(CLOSE_UPSTREAM, "The desktop didn't answer.");
      });
      upstream.on("close", () => closeBoth(1000, "The desktop closed the connection."));
      socket.on("close", () => closeBoth());
      socket.on("error", () => closeBoth());
    },
  );
}
