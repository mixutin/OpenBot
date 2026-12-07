/**
 * Request guards: Host allowlist (individual mode, blocks DNS rebinding),
 * CSRF header check, session cookie resolution, and requireUser/requireAdmin.
 */
import { CSRF_HEADER, CSRF_VALUE } from "@openbot/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ServerContext } from "../context.js";
import { forbidden, HttpError, unauthorized } from "../lib/errors.js";
import { isAdmin, type UserRow } from "../users/store.js";
import { SESSION_COOKIE, SESSION_TTL_MS } from "./sessions.js";

declare module "fastify" {
  interface FastifyRequest {
    /** The signed-in person, if the session cookie is valid. */
    user: UserRow | null;
    /** sha256 of the session token (the auth_sessions id). */
    sessionId: string | null;
  }
}

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Individual mode only answers to localhost names (plus the configured host/publicUrl) on its own port. */
export function isAllowedHost(ctx: ServerContext, hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  let url: URL;
  try {
    url = new URL(`http://${hostHeader}`);
  } catch {
    return false;
  }
  const hostname = url.hostname.toLowerCase();
  // A configured public URL (e.g. behind a local reverse proxy) is trusted on any port.
  if (ctx.config.publicUrl && hostname === new URL(ctx.config.publicUrl).hostname) return true;
  const allowed = new Set(LOCAL_HOSTNAMES);
  const configured = ctx.config.host;
  if (configured && configured !== "0.0.0.0" && configured !== "::") allowed.add(configured.includes(":") ? `[${configured}]` : configured);
  if (!allowed.has(hostname)) return false;
  const port = url.port ? Number(url.port) : 80;
  return !ctx.port || port === ctx.port;
}

export function isSecureRequest(ctx: ServerContext, request: FastifyRequest): boolean {
  return request.protocol === "https" || Boolean(ctx.config.publicUrl?.startsWith("https:"));
}

export function setSessionCookie(ctx: ServerContext, request: FastifyRequest, reply: FastifyReply, token: string): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: isSecureRequest(ctx, request),
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export function clearSessionCookie(ctx: ServerContext, request: FastifyRequest, reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: "/", httpOnly: true, sameSite: "lax", secure: isSecureRequest(ctx, request) });
}

/** Sign the person in on this response. */
export function startSession(ctx: ServerContext, request: FastifyRequest, reply: FastifyReply, userId: string): void {
  const token = ctx.sessions.create(userId, request.headers["user-agent"]);
  setSessionCookie(ctx, request, reply, token);
}

export function registerGuards(app: FastifyInstance, ctx: ServerContext): void {
  app.decorateRequest("user", null);
  app.decorateRequest("sessionId", null);

  app.addHook("onRequest", async (request, reply) => {
    if (ctx.config.mode === "individual" && !isAllowedHost(ctx, request.headers.host)) {
      throw new HttpError(
        403,
        "host_not_allowed",
        `OpenBot only answers on this computer. Open http://127.0.0.1:${ctx.port ?? ctx.config.port} instead.`,
      );
    }
    const path = request.url.split("?")[0]!;
    if (!path.startsWith("/api/")) return;

    if (!SAFE_METHODS.has(request.method) && !path.startsWith("/api/phone/") && request.headers[CSRF_HEADER] !== CSRF_VALUE) {
      throw forbidden(`Requests that change data must send the header "${CSRF_HEADER}: ${CSRF_VALUE}".`, "csrf");
    }

    const found = ctx.sessions.lookup(request.cookies[SESSION_COOKIE]);
    if (found) {
      request.user = found.user;
      request.sessionId = found.sessionId;
      if (found.refreshed) setSessionCookie(ctx, request, reply, request.cookies[SESSION_COOKIE]!);
    }
  });
}

export function requireUser(request: FastifyRequest): UserRow {
  if (!request.user) throw unauthorized("Your session has ended. Sign in again.");
  return request.user;
}

export function requireAdmin(request: FastifyRequest): UserRow {
  const user = requireUser(request);
  if (!isAdmin(user)) throw forbidden("Only workspace admins can do this.", "admin_only");
  return user;
}
