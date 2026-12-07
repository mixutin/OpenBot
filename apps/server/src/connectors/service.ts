/**
 * ConnectorManager: stores each agent's outside-chat bots (agent_connectors),
 * keeps their tokens encrypted, and runs one ConnectorBridge per enabled bot.
 * Status changes are pushed to the agent's owner and the admins as
 * `connector.updated` events.
 */
import type { AgentConnector, AgentConnectorInput, ConnectorConfig, ConnectorPlatform } from "@openbot/shared";
import type { ConnectorManager } from "../agents/contracts.js";
import type { ServerContext } from "../context.js";
import { nowIso, parseJson } from "../db/index.js";
import { badRequest, notFound } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { redact, registerSecret, type Logger } from "../lib/logger.js";
import type { SecretBox } from "../lib/secret.js";
import { isAdmin } from "../users/store.js";
import { ConnectorBridge, type BridgeLimits } from "./bridge.js";
import { resolveConfig, resolveSecrets, secretsComplete, type ConfigPatch } from "./schema.js";
import { ConnectorError, type AdapterFactory } from "./types.js";

type Status = AgentConnector["status"];

interface ConnectorRow {
  id: string;
  agent_id: string;
  platform: ConnectorPlatform;
  enabled: number;
  config: string;
  secrets: string | null;
  status: Status;
  created_at: string;
}

/** Input as validated by the routes (config fields may be null to clear them). */
export interface ConnectorCreate extends Omit<AgentConnectorInput, "config"> {
  config?: ConfigPatch;
}
export type ConnectorUpdate = Partial<ConnectorCreate>;

export interface ConnectorServiceOptions {
  adapterFactory: AdapterFactory;
  limits?: Partial<BridgeLimits>;
}

export const MAX_CONNECTORS_PER_AGENT = 10;
const STOP_TIMEOUT_MS = 5000;

const PLATFORM_NAMES: Record<ConnectorPlatform, string> = { discord: "Discord", telegram: "Telegram", slack: "Slack" };

export class ConnectorService implements ConnectorManager {
  private readonly box: SecretBox;
  private readonly log: Logger;
  private readonly bridges = new Map<string, ConnectorBridge>();
  private readonly details = new Map<string, string>();
  /** Bumped on every start/stop of a connector, so late results of an old start are ignored. */
  private readonly generations = new Map<string, number>();
  private readonly pending = new Map<string, Promise<void>>();
  private generation = 0;
  private closed = false;

  constructor(
    private readonly ctx: ServerContext,
    private readonly options: ConnectorServiceOptions,
  ) {
    this.box = ctx.secrets.derive("openbot:connectors");
    this.log = ctx.log.child("connectors");
  }

  // ------------------------------------------------------------ ConnectorManager

  list(agentId: string): AgentConnector[] {
    return this.ctx.db
      .all<ConnectorRow>("SELECT * FROM agent_connectors WHERE agent_id = ? ORDER BY id", agentId)
      .map((row) => this.toDto(row));
  }

  get(agentId: string, connectorId: string): AgentConnector {
    return this.toDto(this.row(agentId, connectorId));
  }

  async create(agentId: string, input: ConnectorCreate): Promise<AgentConnector> {
    if (!this.ctx.agents.get(agentId)) throw notFound("Agent not found.");
    const count = this.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM agent_connectors WHERE agent_id = ?", agentId)?.n ?? 0;
    if (count >= MAX_CONNECTORS_PER_AGENT) throw badRequest(`An agent can have at most ${MAX_CONNECTORS_PER_AGENT} connectors.`);
    const config = resolveConfig(input.platform, {}, input.config);
    const secrets = resolveSecrets(input.platform, {}, input.secrets);
    const id = newId();
    this.ctx.db.run(
      "INSERT INTO agent_connectors (id, agent_id, platform, enabled, config, secrets, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'stopped', ?)",
      id,
      agentId,
      input.platform,
      input.enabled === false ? 0 : 1,
      JSON.stringify(config),
      this.seal(secrets),
      nowIso(),
    );
    this.restart(id);
    return this.get(agentId, id);
  }

  async update(agentId: string, connectorId: string, input: ConnectorUpdate): Promise<AgentConnector> {
    const row = this.row(agentId, connectorId);
    if (input.platform && input.platform !== row.platform) {
      throw badRequest("A connector can't change platform. Remove it and add a new one.");
    }
    const config = resolveConfig(row.platform, this.configOf(row), input.config);
    const secrets = resolveSecrets(row.platform, this.unseal(row) ?? {}, input.secrets);
    const enabled = input.enabled ?? row.enabled === 1;
    this.ctx.db.run(
      "UPDATE agent_connectors SET enabled = ?, config = ?, secrets = ? WHERE id = ?",
      enabled ? 1 : 0,
      JSON.stringify(config),
      this.seal(secrets),
      connectorId,
    );
    this.restart(connectorId);
    return this.get(agentId, connectorId);
  }

  async remove(agentId: string, connectorId: string): Promise<void> {
    this.row(agentId, connectorId);
    await this.halt(connectorId);
    this.ctx.db.run("DELETE FROM agent_connectors WHERE id = ?", connectorId);
    this.forget(connectorId);
    this.ctx.hub.toUsers(this.recipients(agentId), { type: "connector.removed", agentId, connectorId });
  }

  async removeAll(agentId: string): Promise<void> {
    const rows = this.ctx.db.all<{ id: string }>("SELECT id FROM agent_connectors WHERE agent_id = ?", agentId);
    await Promise.all(rows.map((r) => this.halt(r.id)));
    this.ctx.db.run("DELETE FROM agent_connectors WHERE agent_id = ?", agentId);
    for (const r of rows) this.forget(r.id);
  }

  // ------------------------------------------------------------ lifecycle

  /** Start every enabled connector of a live agent. Does not wait for the connections. */
  startAll(): void {
    this.ctx.db.run("UPDATE agent_connectors SET status = 'stopped' WHERE status != 'stopped'");
    const rows = this.ctx.db.all<{ id: string }>(
      `SELECT c.id FROM agent_connectors c JOIN agents a ON a.id = c.agent_id
       WHERE c.enabled = 1 AND a.deleted_at IS NULL ORDER BY c.id`,
    );
    for (const r of rows) this.restart(r.id);
    if (rows.length) this.log.info(`Starting ${rows.length} connector${rows.length === 1 ? "" : "s"}.`);
  }

  /** Stop everything (server shutdown). */
  async closeAll(): Promise<void> {
    this.closed = true;
    const ids = [...this.bridges.keys()];
    await Promise.all(ids.map((id) => this.halt(id)));
  }

  /** Resolves once the latest start/stop of a connector has settled (for tests and callers that want to wait). */
  async settled(connectorId: string): Promise<void> {
    let current: Promise<void> | undefined;
    while ((current = this.pending.get(connectorId))) {
      await current;
      if (this.pending.get(connectorId) === current) break;
    }
  }

  /** Number of connectors currently running (connected or connecting). */
  runningCount(): number {
    return this.bridges.size;
  }

  private restart(connectorId: string): void {
    if (this.closed) return;
    const gen = ++this.generation;
    this.generations.set(connectorId, gen);
    const promise = this.launch(connectorId, gen).catch((err) => this.log.error("Connector start failed:", err));
    this.pending.set(connectorId, promise);
    void promise.finally(() => {
      if (this.pending.get(connectorId) === promise) this.pending.delete(connectorId);
    });
  }

  private async launch(connectorId: string, gen: number): Promise<void> {
    const current = () => this.generations.get(connectorId) === gen && !this.closed;
    // Everything up to the first await runs synchronously, so the response of
    // create/update already shows the new status.
    const row = this.ctx.db.get<ConnectorRow>("SELECT * FROM agent_connectors WHERE id = ?", connectorId);
    if (!row) return this.stopBridge(connectorId);
    const name = PLATFORM_NAMES[row.platform];
    const agent = this.ctx.agents.get(row.agent_id);
    const secrets = this.unseal(row);
    let blocked: { status: Status; detail?: string } | undefined;
    if (!row.enabled) blocked = { status: "stopped" };
    else if (!agent) blocked = { status: "stopped", detail: "The agent was deleted." };
    else if (!secrets) blocked = { status: "error", detail: "The saved token can't be read (the server secret changed). Enter the token again." };
    else if (!secretsComplete(row.platform, secrets)) {
      blocked = {
        status: "stopped",
        detail: row.platform === "slack" ? "Add the bot token and the app-level token to start it." : "Add the bot token to start it.",
      };
    }
    if (blocked || !agent || !secrets) {
      this.setStatus(row, blocked?.status ?? "stopped", blocked?.detail);
      return this.stopBridge(connectorId);
    }

    this.setStatus(row, "connecting", `Connecting to ${name}…`);
    await this.stopBridge(connectorId);
    if (!current()) return;
    const log = this.log.child(`${row.platform}:${row.id.slice(-6)}`);
    let bridge: ConnectorBridge | undefined;
    try {
      const adapter = await this.options.adapterFactory(row.platform, {
        secrets,
        botName: agent.name,
        log,
        onStatus: (status, detail) => {
          if (current()) this.setStatus(row, status, detail);
        },
      });
      bridge = new ConnectorBridge({
        agentId: row.agent_id,
        platform: row.platform,
        config: this.configOf(row),
        adapter,
        getRunner: () => (this.ctx as Partial<ServerContext>).runner,
        agentExists: () => Boolean(this.ctx.agents.get(row.agent_id)),
        log,
        limits: this.options.limits,
      });
      if (!current()) return;
      this.bridges.set(connectorId, bridge);
      await bridge.start();
      if (!current()) return;
      this.setStatus(row, "connected", adapter.connectedDetail ?? (adapter.accountName ? `Connected as ${adapter.accountName}.` : `Connected to ${name}.`));
      log.info(`Connected${adapter.accountName ? ` as ${adapter.accountName}` : ""}.`);
    } catch (err) {
      if (this.bridges.get(connectorId) === bridge) this.bridges.delete(connectorId);
      await bridge?.stop().catch(() => undefined);
      if (!current()) return;
      const detail = err instanceof ConnectorError ? err.message : connectError(name, err);
      log.warn(detail);
      this.setStatus(row, "error", detail);
    }
  }

  /** Stop a connector's bridge and mark it stopped. */
  private async halt(connectorId: string): Promise<void> {
    this.generations.set(connectorId, ++this.generation);
    await this.stopBridge(connectorId);
    const row = this.ctx.db.get<ConnectorRow>("SELECT * FROM agent_connectors WHERE id = ?", connectorId);
    if (row && row.status !== "stopped") this.setStatus(row, "stopped");
  }

  private async stopBridge(connectorId: string): Promise<void> {
    const bridge = this.bridges.get(connectorId);
    if (!bridge) return;
    this.bridges.delete(connectorId);
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      bridge.stop().catch((err) => this.log.warn("Error while stopping a connector:", (err as Error).message)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STOP_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }

  private forget(connectorId: string): void {
    this.details.delete(connectorId);
    this.generations.delete(connectorId);
  }

  // ------------------------------------------------------------ storage

  private row(agentId: string, connectorId: string): ConnectorRow {
    const row = this.ctx.db.get<ConnectorRow>("SELECT * FROM agent_connectors WHERE id = ? AND agent_id = ?", connectorId, agentId);
    if (!row) throw notFound("Connector not found.");
    return row;
  }

  private configOf(row: ConnectorRow): ConnectorConfig {
    return parseJson<ConnectorConfig>(row.config, {});
  }

  private seal(secrets: Record<string, string>): string | null {
    return Object.keys(secrets).length ? this.box.encrypt(JSON.stringify(secrets)) : null;
  }

  /** Decrypted secrets ({} when none), or null when they can't be decrypted. */
  private unseal(row: Pick<ConnectorRow, "secrets">): Record<string, string> | null {
    if (!row.secrets) return {};
    try {
      const secrets = JSON.parse(this.box.decrypt(row.secrets)) as Record<string, string>;
      for (const value of Object.values(secrets)) registerSecret(value);
      return secrets;
    } catch {
      return null;
    }
  }

  private toDto(row: ConnectorRow): AgentConnector {
    const secrets = this.unseal(row);
    const detail = this.details.get(row.id);
    return {
      id: row.id,
      agentId: row.agent_id,
      platform: row.platform,
      enabled: row.enabled === 1,
      configured: secrets !== null && secretsComplete(row.platform, secrets),
      status: row.status,
      ...(detail ? { detail } : {}),
      config: this.configOf(row),
      createdAt: row.created_at,
    };
  }

  private setStatus(row: ConnectorRow, status: Status, detail?: string): void {
    const exists = this.ctx.db.run("UPDATE agent_connectors SET status = ? WHERE id = ?", status, row.id).changes > 0;
    if (!exists) return;
    if (detail) this.details.set(row.id, detail);
    else this.details.delete(row.id);
    const fresh = this.ctx.db.get<ConnectorRow>("SELECT * FROM agent_connectors WHERE id = ?", row.id);
    if (fresh) this.notify(fresh);
  }

  /** The agent's owner and every active admin: the people who manage its bots. */
  private recipients(agentId: string): Set<string> {
    const agent = this.ctx.agents.get(agentId);
    const recipients = new Set<string>();
    if (agent) recipients.add(agent.ownerId);
    for (const user of this.ctx.users.list()) if (isAdmin(user) && !user.disabled_at) recipients.add(user.id);
    return recipients;
  }

  private notify(row: ConnectorRow): void {
    const recipients = this.recipients(row.agent_id);
    if (recipients.size) this.ctx.hub.toUsers(recipients, { type: "connector.updated", connector: this.toDto(row) });
  }
}

/** A readable status for a failed connection; network problems get plain words instead of error codes. */
function connectError(name: string, err: unknown): string {
  const code = (err as { code?: string })?.code ?? "";
  const message = (err as Error)?.message ?? String(err);
  if (/ENOTFOUND|EAI_AGAIN/.test(code + message)) return `Couldn't reach ${name}: this server can't look up its address. Check the internet connection or DNS.`;
  if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR_CONNECT_TIMEOUT/.test(code + message)) {
    return `Couldn't reach ${name}: the connection failed. Check the internet connection, firewall or proxy.`;
  }
  return `Couldn't connect to ${name}: ${redact(message)}`;
}
