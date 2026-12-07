/** Sign-in, sign-out and the individual-mode launch link. */
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { hashPassword, safeEqual, verifyPassword } from "../../auth/crypto.js";
import { clearSessionCookie, startSession } from "../../auth/guards.js";
import { RateLimiter } from "../../auth/rate-limit.js";
import type { ServerContext } from "../../context.js";
import { tooManyRequests, unauthorized } from "../../lib/errors.js";
import { parse, OK } from "../validate.js";

const loginSchema = z.object({
  email: z.string({ error: "Enter your email address." }).trim().min(1, "Enter your email address.").max(320),
  password: z.string({ error: "Enter your password." }).min(1, "Enter your password.").max(1000),
});

export function authRoutes(app: FastifyInstance, ctx: ServerContext): void {
  // Checked in this order, all before the (deliberately slow) password check:
  // one address can't flood sign-ins, one account can't be guessed from many
  // addresses, and one address gets 10 tries per account.
  const perIp = new RateLimiter(30, 60 * 1000);
  const perAccount = new RateLimiter(30, 15 * 60 * 1000);
  const limiter = new RateLimiter(10, 15 * 60 * 1000);
  // Compared against when the email is unknown, so timing doesn't reveal which emails exist.
  let dummyHash: Promise<string> | undefined;

  app.post("/api/auth/login", async (request, reply) => {
    const body = parse(loginSchema, request.body);
    const email = body.email.toLowerCase();
    const key = `${request.ip}|${email}`;
    if (!perIp.attempt(request.ip)) {
      throw tooManyRequests("Too many sign-in attempts from your network. Wait a minute, then try again.");
    }
    if (!perAccount.attempt(email) || !limiter.attempt(key)) {
      throw tooManyRequests("Too many sign-in attempts. Wait 15 minutes, then try again.");
    }
    const user = ctx.users.getByEmail(body.email);
    dummyHash ??= hashPassword("not a real password");
    const ok = await verifyPassword(body.password, user?.password_hash ?? (await dummyHash));
    if (!user || !ok) throw unauthorized("That email and password don't match. Check them and try again.", "invalid_credentials");
    if (user.disabled_at) throw unauthorized("This account has been deactivated. Ask a workspace admin to turn it back on.", "account_disabled");
    limiter.reset(key);
    startSession(ctx, request, reply, user.id);
    return ctx.users.toDto(user, user);
  });

  app.post("/api/auth/logout", async (request, reply) => {
    if (request.sessionId) {
      ctx.sessions.delete(request.sessionId);
      // An open tab of this session must stop receiving events too.
      ctx.hub.disconnectSession(request.sessionId);
    }
    clearSessionCookie(ctx, request, reply);
    return OK;
  });

  /** Individual mode: exchange the launch token for a session cookie (the desktop app or `openbot start` link). */
  app.get("/api/auth/local", async (request, reply) => {
    const { token } = request.query as { token?: unknown };
    const valid =
      ctx.config.mode === "individual" && typeof ctx.launchToken === "string" && typeof token === "string" && safeEqual(token, ctx.launchToken);
    const owner = valid ? ctx.users.owner() : undefined;
    if (!owner) {
      return reply
        .code(401)
        .type("text/plain; charset=utf-8")
        .send("This sign-in link isn't valid anymore. Open OpenBot from the desktop app, or use the link printed by `openbot start`.");
    }
    startSession(ctx, request, reply, owner.id);
    return reply.redirect("/", 302);
  });
}
