/**
 * A server for runtime/LLM tests that loads only the given extensions (not
 * the full default set), so these tests don't depend on other modules.
 * Mirrors the TestServer API from ../helpers.ts.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Role } from "@openbot/shared";
import { hashPassword } from "../../src/auth/crypto.js";
import { SESSION_COOKIE } from "../../src/auth/sessions.js";
import { createContext, type ServerContext } from "../../src/context.js";
import { buildApp } from "../../src/http/app.js";
import type { ServerExtension } from "../../src/index.js";
import { loadServerConfig, type ServerConfigInput } from "../../src/lib/config.js";
import { Logger } from "../../src/lib/logger.js";
import type { ApiResponse } from "../helpers.js";
import type { FastifyInstance } from "fastify";

export interface BareServer {
  app: FastifyInstance;
  context: ServerContext;
  url: string;
  dataDir: string;
  api(method: string, url: string, opts?: { body?: unknown; cookie?: string; headers?: Record<string, string> }): Promise<ApiResponse>;
  addUser(opts?: { role?: Role; password?: string }): Promise<{ id: string; cookie: string; handle: string }>;
  cleanup(): Promise<void>;
}

let counter = 0;

export async function startBareServer(
  opts: { mode?: "individual" | "enterprise"; extensions?: ServerExtension[]; listen?: boolean; config?: ServerConfigInput } = {},
): Promise<BareServer> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-rt-test-"));
  const config = loadServerConfig({
    env: {},
    overrides: { mode: opts.mode ?? "enterprise", dataDir, host: "127.0.0.1", port: 0, ...opts.config, logLevel: "silent" },
  });
  const ctx = createContext({ config, log: new Logger("silent") });
  const app = await buildApp(ctx);
  for (const ext of opts.extensions ?? []) await ext(ctx, app);
  if (opts.listen) {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    ctx.port = typeof address === "object" && address ? address.port : null;
  } else {
    await app.ready();
  }

  const server: BareServer = {
    app,
    context: ctx,
    dataDir,
    url: `http://127.0.0.1:${ctx.port ?? 0}`,
    async api(method, url, o = {}) {
      const res = await app.inject({
        method: method as "GET",
        url,
        headers: {
          host: ctx.port ? `127.0.0.1:${ctx.port}` : "127.0.0.1",
          "x-requested-with": "openbot",
          ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
          ...(o.cookie ? { cookie: `${SESSION_COOKIE}=${o.cookie}` } : {}),
          ...o.headers,
        },
        payload: o.body === undefined ? undefined : JSON.stringify(o.body),
      });
      let body: unknown = res.body;
      try {
        body = res.json();
      } catch {
        /* not JSON */
      }
      return { status: res.statusCode, body, headers: res.headers, cookies: res.cookies as ApiResponse["cookies"] };
    },
    async addUser(u = {}) {
      const n = ++counter;
      const row = ctx.users.create({
        email: `rt-person${n}@example.com`,
        name: `RT Person ${n}`,
        passwordHash: u.password ? await hashPassword(u.password) : "scrypt$unusable",
        role: u.role ?? "member",
      });
      return { id: row.id, cookie: ctx.sessions.create(row.id), handle: row.handle };
    },
    async cleanup() {
      ctx.hub.close();
      await ctx.runCloseHandlers();
      await app.close();
      ctx.db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
  return server;
}
