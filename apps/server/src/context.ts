/**
 * ServerContext: the services one running server shares. Later modules
 * (agent runner, runtimes, LLM proxy, phone, connectors) receive it in their
 * extension function and may add their own services by augmenting this
 * interface:
 *
 *   declare module "../context.js" { interface ServerContext { runner: AgentRunner } }
 */
import type { FastifyRequest } from "fastify";
import { AgentStore } from "./agents/store.js";
import { InviteStore } from "./auth/invites.js";
import { SessionStore } from "./auth/sessions.js";
import { ChannelService } from "./chat/channels.js";
import { MessageService } from "./chat/messages.js";
import { openDatabase, type Db } from "./db/index.js";
import { Bus } from "./lib/bus.js";
import type { ServerConfig } from "./lib/config.js";
import type { Logger } from "./lib/logger.js";
import { loadOrCreateSecret, SecretBox } from "./lib/secret.js";
import { VERSION } from "./lib/version.js";
import { ProxyTrust } from "./http/proxy-trust.js";
import { RealtimeHub } from "./realtime/hub.js";
import { SettingsService } from "./settings/service.js";
import { UserStore } from "./users/store.js";

export interface ServerContext {
  config: ServerConfig;
  log: Logger;
  db: Db;
  /** Encrypts secrets at rest; derive() gives independent keys for other purposes. */
  secrets: SecretBox;
  bus: Bus;
  hub: RealtimeHub;
  users: UserStore;
  sessions: SessionStore;
  invites: InviteStore;
  agents: AgentStore;
  channels: ChannelService;
  messages: MessageService;
  settings: SettingsService;
  /** Feature flags other modules switch on (e.g. the runtime module sets docker once it reaches Docker). */
  features: { docker: boolean };
  /** Which peers may act as reverse proxies when trustProxy is "auto" (the runtime module adds the agents' networks). */
  proxyTrust: ProxyTrust;
  version: string;
  /** Individual mode: the token GET /api/auth/local accepts. */
  launchToken?: string;
  /** The port the server listens on, once started. */
  port: number | null;
  /** Base URL for links (no trailing slash): publicUrl, else the request's origin, else the listen address. */
  baseUrl(request?: FastifyRequest): string;
  /** Register cleanup to run when the server closes (in reverse order). */
  onClose(fn: () => Promise<void> | void): void;
  /** Run the registered cleanups. Called by close(). */
  runCloseHandlers(): Promise<void>;
}

export interface CreateContextOptions {
  config: ServerConfig;
  log: Logger;
  launchToken?: string;
}

export function createContext({ config, log, launchToken }: CreateContextOptions): ServerContext {
  const db = openDatabase(config.dataDir);
  const secrets = new SecretBox(loadOrCreateSecret(config.dataDir));
  const bus = new Bus();
  bus.on("error", (err) => log.error("Event handler failed:", err));
  const hub = new RealtimeHub(log.child("realtime"));
  const users = new UserStore(db);
  users.isOnline = (id) => hub.isOnline(id);
  const agents = new AgentStore(db);
  const channels = new ChannelService(db, hub, users, agents);
  hub.setMembership(channels);
  const messages = new MessageService(db, hub, bus, channels, agents);
  const sessions = new SessionStore(db);
  hub.setSessionCheck((id) => sessions.isActive(id));
  const closeHandlers: Array<() => Promise<void> | void> = [];

  // runtimes, runner and approvals are filled in by their extensions (see extensions.ts).
  const ctx = {
    config,
    log,
    db,
    secrets,
    bus,
    hub,
    users,
    sessions,
    invites: new InviteStore(db),
    agents,
    channels,
    messages,
    settings: new SettingsService(db, secrets, config),
    features: { docker: false },
    proxyTrust: new ProxyTrust(),
    version: VERSION,
    launchToken,
    port: null,
    baseUrl(request) {
      if (config.publicUrl) return config.publicUrl;
      if (request) return `${request.protocol}://${request.host}`;
      const host = config.host === "0.0.0.0" || config.host === "::" ? "localhost" : config.host;
      return `http://${host.includes(":") ? `[${host}]` : host}:${ctx.port ?? config.port}`;
    },
    onClose(fn) {
      closeHandlers.push(fn);
    },
    async runCloseHandlers() {
      for (const fn of closeHandlers.reverse()) {
        try {
          await fn();
        } catch (err) {
          log.error("Error while shutting down:", err);
        }
      }
      closeHandlers.length = 0;
    },
  } as ServerContext;
  return ctx;
}
