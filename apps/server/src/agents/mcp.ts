/**
 * MCP connections configured per agent. Env vars and headers often hold
 * tokens, so they are stored encrypted and never returned: clients only see
 * which keys are set (envKeys / headerKeys).
 */
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type { McpServer, McpServerInput, McpTransport } from "@openbot/shared";
import type { Db } from "../db/index.js";
import { bool, nowIso, parseJson } from "../db/index.js";
import { conflict, notFound } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import type { SecretBox } from "../lib/secret.js";

/** Names the runner uses itself. */
export const RESERVED_MCP_NAMES = new Set(["openbot"]);

interface McpRow {
  id: string;
  agent_id: string;
  name: string;
  transport: McpTransport;
  config: string;
  enabled: number;
  created_at: string;
}

interface StoredConfig {
  command?: string;
  args?: string[];
  url?: string;
  /** Encrypted JSON of McpSecrets. */
  secrets?: string;
}

interface McpSecrets {
  env: Record<string, string>;
  headers: Record<string, string>;
}

/** Apply a write-only map patch: a value sets the key, "" removes it, missing keys stay. */
function mergeSecrets(current: Record<string, string>, patch: Record<string, string> | undefined): Record<string, string> {
  if (!patch) return current;
  const out = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (v === "") delete out[k];
    else out[k] = v;
  }
  return out;
}

export class McpStore {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
  ) {}

  private rows(agentId: string): McpRow[] {
    return this.db.all<McpRow>("SELECT * FROM agent_mcp_servers WHERE agent_id = ? ORDER BY created_at, id", agentId);
  }

  private row(agentId: string, id: string): McpRow {
    const row = this.db.get<McpRow>("SELECT * FROM agent_mcp_servers WHERE id = ? AND agent_id = ?", id, agentId);
    if (!row) throw notFound("This MCP connection doesn't exist.", "mcp_not_found");
    return row;
  }

  private secrets(config: StoredConfig): McpSecrets {
    if (!config.secrets) return { env: {}, headers: {} };
    try {
      const s = JSON.parse(this.box.decrypt(config.secrets)) as Partial<McpSecrets>;
      return { env: s.env ?? {}, headers: s.headers ?? {} };
    } catch {
      return { env: {}, headers: {} };
    }
  }

  private toDto(row: McpRow): McpServer {
    const config = parseJson<StoredConfig>(row.config, {});
    const secrets = this.secrets(config);
    return {
      id: row.id,
      agentId: row.agent_id,
      name: row.name,
      transport: row.transport,
      ...(row.transport === "stdio" ? { command: config.command ?? "", args: config.args ?? [] } : { url: config.url ?? "" }),
      envKeys: Object.keys(secrets.env).sort(),
      headerKeys: Object.keys(secrets.headers).sort(),
      enabled: Boolean(row.enabled),
      createdAt: row.created_at,
    };
  }

  private checkName(agentId: string, name: string, exceptId?: string): void {
    if (RESERVED_MCP_NAMES.has(name.toLowerCase())) throw conflict(`"${name}" is reserved. Choose another name.`, "mcp_name_reserved");
    const clash = this.db.get<{ id: string }>(
      "SELECT id FROM agent_mcp_servers WHERE agent_id = ? AND lower(name) = lower(?) AND id != ?",
      agentId,
      name,
      exceptId ?? "",
    );
    if (clash) throw conflict(`This AI employee already has a connection named ${name}.`, "mcp_name_taken");
  }

  private store(transport: McpTransport, input: Partial<McpServerInput>, secrets: McpSecrets): string {
    const config: StoredConfig =
      transport === "stdio" ? { command: input.command, args: input.args ?? [] } : { url: input.url };
    const kept: McpSecrets = transport === "stdio" ? { env: secrets.env, headers: {} } : { env: {}, headers: secrets.headers };
    if (Object.keys(kept.env).length || Object.keys(kept.headers).length) config.secrets = this.box.encrypt(JSON.stringify(kept));
    return JSON.stringify(config);
  }

  list(agentId: string): McpServer[] {
    return this.rows(agentId).map((r) => this.toDto(r));
  }

  get(agentId: string, id: string): McpServer {
    return this.toDto(this.row(agentId, id));
  }

  create(agentId: string, input: McpServerInput): McpServer {
    this.checkName(agentId, input.name);
    const id = newId();
    const secrets: McpSecrets = { env: mergeSecrets({}, input.env), headers: mergeSecrets({}, input.headers) };
    this.db.run(
      "INSERT INTO agent_mcp_servers (id, agent_id, name, transport, config, enabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      id,
      agentId,
      input.name,
      input.transport,
      this.store(input.transport, input, secrets),
      bool(input.enabled ?? true),
      nowIso(),
    );
    return this.get(agentId, id);
  }

  update(agentId: string, id: string, patch: Partial<McpServerInput>): McpServer {
    const row = this.row(agentId, id);
    const current = this.toDto(row);
    const config = parseJson<StoredConfig>(row.config, {});
    const name = patch.name ?? row.name;
    if (patch.name !== undefined) this.checkName(agentId, name, id);
    const transport = patch.transport ?? row.transport;
    const old = this.secrets(config);
    const secrets: McpSecrets = { env: mergeSecrets(old.env, patch.env), headers: mergeSecrets(old.headers, patch.headers) };
    const merged: Partial<McpServerInput> = {
      command: patch.command ?? current.command,
      args: patch.args ?? current.args,
      url: patch.url ?? current.url,
    };
    this.db.run(
      "UPDATE agent_mcp_servers SET name = ?, transport = ?, config = ?, enabled = ? WHERE id = ?",
      name,
      transport,
      this.store(transport, merged, secrets),
      patch.enabled === undefined ? row.enabled : bool(patch.enabled),
      id,
    );
    return this.get(agentId, id);
  }

  remove(agentId: string, id: string): void {
    this.row(agentId, id);
    this.db.run("DELETE FROM agent_mcp_servers WHERE id = ?", id);
  }

  /** Enabled connections in the SDK's shape, with their secrets, for one run. */
  sdkConfigs(agentId: string): Record<string, McpServerConfig> {
    const out: Record<string, McpServerConfig> = {};
    for (const row of this.rows(agentId)) {
      if (!row.enabled) continue;
      const config = parseJson<StoredConfig>(row.config, {});
      const secrets = this.secrets(config);
      if (row.transport === "stdio") {
        if (!config.command) continue;
        out[row.name] = { type: "stdio", command: config.command, args: config.args ?? [], env: secrets.env };
      } else if (config.url) {
        out[row.name] = { type: row.transport, url: config.url, headers: secrets.headers };
      }
    }
    return out;
  }
}
