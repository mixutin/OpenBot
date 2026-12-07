/**
 * Connectors: per-agent Discord, Telegram and Slack bots, so people outside
 * the workspace can talk to an agent there. Sets ctx.connectors, adds the
 * /api/agents/:id/connectors routes and starts every enabled bot.
 *
 * Bots only connect when a connector with a token exists, so a fresh server
 * (and the test suite) starts no bots and opens no connections.
 */
import type { ServerExtension } from "../index.js";
import { createAdapter } from "./adapters/index.js";
import type { BridgeLimits } from "./bridge.js";
import { connectorRoutes } from "./routes.js";
import { ConnectorService } from "./service.js";
import type { AdapterFactory } from "./types.js";

export interface ConnectorsExtensionOptions {
  /** Builds platform adapters. Tests pass a fake. */
  adapterFactory?: AdapterFactory;
  limits?: Partial<BridgeLimits>;
}

export function createConnectorsExtension(options: ConnectorsExtensionOptions = {}): ServerExtension {
  return (ctx, app) => {
    const service = new ConnectorService(ctx, { adapterFactory: options.adapterFactory ?? createAdapter, limits: options.limits });
    ctx.connectors = service;
    connectorRoutes(app, ctx, service);
    ctx.onClose(() => service.closeAll());
    // ctx.runner is read when a message arrives, so starting before the agents module finished is fine.
    service.startAll();
  };
}

export const register: ServerExtension = createConnectorsExtension();

export { ConnectorService } from "./service.js";
export type { Adapter, AdapterFactory, AdapterOptions, IncomingMessage } from "./types.js";
