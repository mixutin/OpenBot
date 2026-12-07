/**
 * Sudo for full-access local agents (individual mode only).
 *
 * The person stores their sudo password once (PUT /api/me/sudo). It is kept
 * AES-256-GCM encrypted in user_secrets and never put in an environment
 * variable or a command line. Claude Code gets
 * SUDO_ASKPASS=<dataDir>/bin/openbot-askpass; when it runs `sudo -A`, the
 * helper asks POST /api/internal/sudo/askpass with the run's token, and the
 * server answers with the password only for a live run of an agent allowed to
 * use sudo that a person started (never outside chats or phone calls), and with
 * policy "ask" only after the person approves.
 *
 * The server can't tell sudo from any other program of the run calling the
 * helper: an agent that runs the helper itself sees the password (and it then
 * reaches the model). A full-access agent runs as the person anyway; the
 * approval card says so instead of promising more.
 */
import fs from "node:fs";
import path from "node:path";
import type { SudoStatus } from "@openbot/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ApprovalService } from "../agents/approvals.js";
import { requireUser } from "../auth/guards.js";
import type { ServerContext } from "../context.js";
import { nowIso } from "../db/index.js";
import { badRequest, forbidden, HttpError, notFound, unauthorized } from "../lib/errors.js";
import { registerSecret, type Logger } from "../lib/logger.js";
import type { SecretBox } from "../lib/secret.js";
import { tokenFromHeaders, type RunTokens } from "../llm/tokens.js";
import { OK, parse } from "../http/validate.js";

export const SUDO_SECRET_KIND = "sudo";
export const ASKPASS_PATH = "/api/internal/sudo/askpass";
/** How long a sudo approval card waits for an answer. */
export const SUDO_APPROVAL_TIMEOUT_MS = 5 * 60_000;

interface Stored {
  password: string;
  policy: SudoStatus["policy"];
}

export class SudoStore {
  constructor(
    private readonly ctx: Pick<ServerContext, "db">,
    private readonly box: SecretBox,
  ) {}

  private row(userId: string) {
    return this.ctx.db.get<{ ciphertext: string; updated_at: string }>(
      "SELECT ciphertext, updated_at FROM user_secrets WHERE user_id = ? AND kind = ?",
      userId,
      SUDO_SECRET_KIND,
    );
  }

  /** The stored password and policy, or null. */
  reveal(userId: string): Stored | null {
    const row = this.row(userId);
    if (!row) return null;
    try {
      const stored = JSON.parse(this.box.decrypt(row.ciphertext)) as Stored;
      registerSecret(stored.password);
      return stored;
    } catch {
      return null;
    }
  }

  status(userId: string): SudoStatus {
    const row = this.row(userId);
    const stored = row ? this.reveal(userId) : null;
    return { set: Boolean(stored), policy: stored?.policy ?? "ask", updatedAt: stored ? row!.updated_at : null };
  }

  /** Store a new password and/or policy. Without a password the stored one is kept. */
  set(userId: string, input: { password?: string; policy: SudoStatus["policy"] }): SudoStatus {
    const password = input.password ?? this.reveal(userId)?.password;
    if (!password) throw badRequest("Enter your sudo password.", "password_required");
    const now = nowIso();
    this.ctx.db.run(
      `INSERT INTO user_secrets (user_id, kind, ciphertext, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, kind) DO UPDATE SET ciphertext = excluded.ciphertext, updated_at = excluded.updated_at`,
      userId,
      SUDO_SECRET_KIND,
      this.box.encrypt(JSON.stringify({ password, policy: input.policy } satisfies Stored)),
      now,
      now,
    );
    return this.status(userId);
  }

  remove(userId: string): void {
    this.ctx.db.run("DELETE FROM user_secrets WHERE user_id = ? AND kind = ?", userId, SUDO_SECRET_KIND);
  }
}

/**
 * Write the SUDO_ASKPASS helper (POSIX sh + curl). The run token is passed to
 * curl on stdin (--config -) so it doesn't show up in the process list.
 */
export function writeAskpassHelper(dataDir: string): string {
  const dir = path.join(dataDir, "bin");
  const file = path.join(dir, "openbot-askpass");
  const script = `#!/bin/sh
# OpenBot sudo helper (SUDO_ASKPASS for "sudo -A"). It asks the OpenBot server
# for the sudo password of the current agent run; the server may first ask the
# person to approve. Prints the password for sudo; nothing is stored here.
if [ -z "\${OPENBOT_SUDO_URL:-}" ] || [ -z "\${OPENBOT_SUDO_TOKEN:-}" ]; then
  echo "openbot-askpass: only works inside an OpenBot agent run." >&2
  exit 1
fi
if ! command -v curl >/dev/null 2>&1; then
  echo "openbot-askpass: curl is needed for sudo -A. Install curl." >&2
  exit 1
fi
printf 'header = "Authorization: Bearer %s"\\n' "$OPENBOT_SUDO_TOKEN" |
  curl -fsS --max-time 330 -X POST -H "x-requested-with: openbot" --config - "$OPENBOT_SUDO_URL" || {
    echo "openbot-askpass: sudo was not allowed (no stored password, denied, or timed out)." >&2
    exit 1
  }
`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const current = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
  if (current !== script) fs.writeFileSync(file, script, { mode: 0o700 });
  fs.chmodSync(file, 0o700);
  return file;
}

const sudoInput = z.object({
  password: z
    .string()
    .min(1, "Enter your sudo password.")
    .max(1024)
    .regex(/^[^\r\n]*$/, "A sudo password can't contain line breaks.")
    .optional(),
  policy: z.enum(["ask", "auto"]).default("ask"),
});

const isLoopbackIp = (ip: string) => ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";

export interface SudoRouteDeps {
  store: SudoStore;
  tokens: RunTokens;
  log: Logger;
  /** The agents module's approval service, once it is loaded. */
  approvals: () => Pick<ApprovalService, "request"> | undefined;
}

export function sudoRoutes(app: FastifyInstance, ctx: ServerContext, deps: SudoRouteDeps): void {
  const requireIndividual = (request: FastifyRequest) => {
    const user = requireUser(request);
    if (ctx.config.mode !== "individual") {
      throw notFound("Sudo is only available when OpenBot runs on your own computer.", "sudo_unavailable");
    }
    return user;
  };

  app.get("/api/me/sudo", async (request): Promise<SudoStatus> => deps.store.status(requireIndividual(request).id));

  app.put("/api/me/sudo", async (request): Promise<SudoStatus> => {
    const user = requireIndividual(request);
    const input = parse(sudoInput, request.body);
    const status = deps.store.set(user.id, input);
    deps.log.info(`${user.handle} ${input.password ? "stored a sudo password" : "changed the sudo policy"} (policy: ${status.policy}).`);
    return status;
  });

  app.delete("/api/me/sudo", async (request) => {
    const user = requireIndividual(request);
    deps.store.remove(user.id);
    deps.log.info(`${user.handle} removed their stored sudo password.`);
    return OK;
  });

  // Called by the askpass helper. Authenticated by the run token, local connections only.
  app.post(ASKPASS_PATH, async (request, reply) => {
    if (ctx.config.mode !== "individual") throw notFound();
    if (!isLoopbackIp(request.ip)) throw forbidden("Only local agent runs can ask for sudo.");
    const who = deps.tokens.lookup(tokenFromHeaders(request.headers));
    if (!who) throw unauthorized("Unknown or expired run token.", "bad_token");
    const agent = ctx.agents.get(who.agentId);
    if (!agent) throw notFound("This AI employee no longer exists.");
    const label = `agent @${agent.handle} (${agent.id}), run ${who.runId}`;
    if (agent.runtime !== "local" || !agent.capabilities.fullAccess || !agent.capabilities.sudo) {
      deps.log.warn(`Sudo refused for ${label}: the agent isn't allowed to use sudo.`);
      throw forbidden(`${agent.name} isn't allowed to use sudo.`, "sudo_not_allowed");
    }
    // Outside chats and phone calls (no person behind the run) never get anyone's password.
    if (!who.userId) {
      deps.log.warn(`Sudo refused for ${label}: the run comes from an outside chat or phone call.`);
      throw forbidden("sudo isn't available in outside chats and phone calls.", "sudo_not_allowed");
    }
    const userId = who.userId;
    const stored = deps.store.reveal(userId);
    if (!stored) {
      deps.log.warn(`Sudo refused for ${label}: no sudo password is stored for user ${userId}.`);
      throw notFound("No sudo password is stored.", "sudo_not_set");
    }

    if (stored.policy === "ask") {
      const approvals = deps.approvals();
      if (!approvals) throw new HttpError(503, "approvals_unavailable", "Approvals aren't available, so sudo can't be confirmed.");
      // Expire the card if the helper gives up (sudo was interrupted).
      const abort = new AbortController();
      const onClose = () => {
        if (!reply.sent) abort.abort();
      };
      request.raw.socket.once("close", onClose);
      const outcome = await approvals
        .request({
          agentId: agent.id,
          userId,
          runId: who.runId,
          kind: "sudo",
          title: `${agent.name} wants to run a command as administrator (sudo)`,
          detail:
            "Allow to release your stored sudo password to the program asking for it in this run. OpenBot can't tell whether sudo or the agent itself asks, so only allow it if you expect an administrator command now.",
          timeoutMs: SUDO_APPROVAL_TIMEOUT_MS,
          signal: abort.signal,
        })
        .finally(() => request.raw.socket.off("close", onClose));
      if (outcome !== "approved") {
        deps.log.info(`Sudo ${outcome} for ${label} (user ${userId}).`);
        throw forbidden(outcome === "denied" ? "Sudo was denied." : "Nobody approved sudo in time.", `sudo_${outcome}`);
      }
    }

    deps.log.info(`Sudo password released for ${label} (user ${userId}, policy ${stored.policy}).`);
    return reply.type("text/plain; charset=utf-8").header("cache-control", "no-store").send(`${stored.password}\n`);
  });
}
