/**
 * OpenBot server entry point, used by the CLI and the desktop app:
 *
 *   const server = await startServer({ config: { mode: "individual", port: 0 }, launchToken });
 *   open(`${server.url}/api/auth/local?token=${launchToken}`);
 *   await server.close();
 */
import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { createContext, type ServerContext } from "./context.js";
import { buildApp } from "./http/app.js";
import { loadServerConfig, type ServerConfig, type ServerConfigInput } from "./lib/config.js";
import { log as rootLog, registerSecret, type Logger } from "./lib/logger.js";
import { packageRoot } from "./lib/version.js";
import { seedIndividual } from "./setup/seed.js";
import { defaultExtensions } from "./extensions.js";

/** Adds routes or services. Runs after the core routes are registered and before the server listens. */
export type ServerExtension = (ctx: ServerContext, app: FastifyInstance) => Promise<void> | void;

export interface StartServerOptions {
  /** Settings that override the config file and environment (e.g. CLI flags). */
  config?: ServerConfigInput;
  /** JSON config file to read. */
  configFile?: string;
  /** Environment to read OPENBOT_* and ANTHROPIC_* from (default: process.env). */
  env?: NodeJS.ProcessEnv;
  /** Individual mode: secret for GET /api/auth/local?token=. Valid until the server stops. */
  launchToken?: string;
  log?: Logger;
  /** Modules to load. Default: environments, agents, phone and connectors (see extensions.ts). */
  extensions?: ServerExtension[];
  /** Set false to build everything without opening a port (tests use app.inject). Default true. */
  listen?: boolean;
}

export interface RunningServer {
  /** Base URL, e.g. http://127.0.0.1:7420. */
  url: string;
  close(): Promise<void>;
  app: FastifyInstance;
  context: ServerContext;
}

/** In the monorepo, use apps/web/dist when no web folder is configured. */
function findWebDir(config: ServerConfig): string | undefined {
  if (config.webDir) return config.webDir;
  const candidate = path.resolve(packageRoot, "..", "web", "dist");
  return fs.existsSync(path.join(candidate, "index.html")) ? candidate : undefined;
}

export async function startServer(options: StartServerOptions = {}): Promise<RunningServer> {
  const config = loadServerConfig({ file: options.configFile, env: options.env, overrides: options.config });
  config.webDir = findWebDir(config);
  const log = options.log ?? rootLog;
  log.setLevel(config.logLevel);
  registerSecret(config.anthropicApiKey);
  registerSecret(options.launchToken);

  const ctx = createContext({ config, log, launchToken: options.launchToken });
  let app: FastifyInstance | undefined;
  try {
    if (config.mode === "individual") await seedIndividual(ctx);
    ctx.sessions.pruneExpired();
    app = await buildApp(ctx);
    for (const extension of options.extensions ?? defaultExtensions()) await extension(ctx, app);

    if (options.listen !== false) {
      await app.listen({ host: config.host, port: config.port });
      const address = app.server.address();
      ctx.port = typeof address === "object" && address ? address.port : config.port;
    } else {
      await app.ready();
    }
  } catch (err) {
    await app?.close().catch(() => undefined);
    ctx.hub.close();
    ctx.db.close();
    throw err;
  }

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    ctx.hub.close();
    await ctx.runCloseHandlers();
    await app.close();
    ctx.db.close();
  };

  return { url: ctx.baseUrl(), close, app, context: ctx };
}

export { createContext, type ServerContext } from "./context.js";
export { loadServerConfig, ConfigError, DEFAULT_PORT, type ServerConfig, type ServerConfigInput } from "./lib/config.js";
export { Logger, log } from "./lib/logger.js";
export { newId } from "./lib/ids.js";
export { HttpError } from "./lib/errors.js";
export { defaultDataDir } from "./lib/paths.js";
export { randomToken } from "./auth/crypto.js";
export { requireUser, requireAdmin } from "./auth/guards.js";
export type { BusEvents } from "./lib/bus.js";
export type { ChannelInfo } from "./chat/types.js";
