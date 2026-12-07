/**
 * Workspace settings stored as JSON in the settings table. Secrets (the
 * Anthropic API key, phone credentials) are encrypted with the server
 * secret and never returned by the API.
 */
import { DEFAULT_MODEL, type Settings, type SettingsInput } from "@openbot/shared";
import type { Db } from "../db/index.js";
import { parseJson } from "../db/index.js";
import type { ServerConfig } from "../lib/config.js";
import type { SecretBox } from "../lib/secret.js";

export const DEFAULT_WORKSPACE_NAME = "OpenBot";
export const DEFAULT_AGENT_HOP_LIMIT = 4;

type PhoneProvider = Settings["phone"]["provider"];

interface StoredPhone {
  provider: PhoneProvider;
  number: string;
  /** Encrypted JSON of PhoneSecrets. */
  secrets?: string;
}

export interface PhoneSecrets {
  accountSid?: string;
  authToken?: string;
  apiKey?: string;
}

export interface PhoneConfig extends PhoneSecrets {
  provider: PhoneProvider;
  number: string;
}

const KEYS = {
  workspaceName: "workspaceName",
  defaultModel: "defaultModel",
  agentHopLimit: "agentHopLimit",
  anthropicApiKey: "anthropicApiKey",
  phone: "phone",
} as const;

export class SettingsService {
  constructor(
    private readonly db: Db,
    private readonly box: SecretBox,
    private readonly config: ServerConfig,
  ) {}

  /** Read any setting (JSON). Extensions may store their own keys; prefix them, e.g. "phone.webhookSecret". */
  getValue<T>(key: string, fallback: T): T {
    const row = this.db.get<{ value: string }>("SELECT value FROM settings WHERE key = ?", key);
    return row ? parseJson<T>(row.value, fallback) : fallback;
  }

  setValue(key: string, value: unknown): void {
    if (value === undefined || value === null) {
      this.db.run("DELETE FROM settings WHERE key = ?", key);
      return;
    }
    this.db.run(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      JSON.stringify(value),
    );
  }

  /** Store an encrypted secret setting ("" or null clears it). */
  setSecret(key: string, value: string | null | undefined): void {
    this.setValue(key, value ? this.box.encrypt(value) : null);
  }

  getSecret(key: string): string | undefined {
    const sealed = this.getValue<string | null>(key, null);
    if (!sealed) return undefined;
    try {
      return this.box.decrypt(sealed);
    } catch {
      return undefined;
    }
  }

  workspaceName(): string {
    return this.getValue(KEYS.workspaceName, DEFAULT_WORKSPACE_NAME);
  }

  defaultModel(): string {
    return this.getValue(KEYS.defaultModel, DEFAULT_MODEL);
  }

  agentHopLimit(): number {
    return this.getValue(KEYS.agentHopLimit, DEFAULT_AGENT_HOP_LIMIT);
  }

  /** The key the LLM proxy should use: ANTHROPIC_API_KEY (env/config) wins over the stored one. */
  anthropicApiKey(): string | undefined {
    return this.config.anthropicApiKey || this.getSecret(KEYS.anthropicApiKey);
  }

  phoneConfig(): PhoneConfig {
    const stored = this.getValue<StoredPhone>(KEYS.phone, { provider: "none", number: "" });
    let secrets: PhoneSecrets = {};
    if (stored.secrets) {
      try {
        secrets = JSON.parse(this.box.decrypt(stored.secrets)) as PhoneSecrets;
      } catch {
        secrets = {};
      }
    }
    return { provider: stored.provider, number: stored.number, ...secrets };
  }

  phoneConfigured(): boolean {
    const p = this.phoneConfig();
    if (p.provider === "none" || !p.number) return false;
    if (p.provider === "twilio") return Boolean(p.accountSid && p.authToken);
    return Boolean(p.apiKey);
  }

  get(): Settings {
    const phone = this.phoneConfig();
    return {
      workspaceName: this.workspaceName(),
      defaultModel: this.defaultModel(),
      agentHopLimit: this.agentHopLimit(),
      anthropicKeySet: Boolean(this.anthropicApiKey()),
      phone: { provider: phone.provider, number: phone.number, configured: this.phoneConfigured() },
    };
  }

  update(input: SettingsInput): Settings {
    this.db.transaction(() => {
      if (input.workspaceName !== undefined) this.setValue(KEYS.workspaceName, input.workspaceName.trim());
      if (input.defaultModel !== undefined) this.setValue(KEYS.defaultModel, input.defaultModel.trim());
      if (input.agentHopLimit !== undefined) this.setValue(KEYS.agentHopLimit, input.agentHopLimit);
      if (input.anthropicApiKey !== undefined) this.setSecret(KEYS.anthropicApiKey, input.anthropicApiKey.trim());
      if (input.phone) {
        const current = this.phoneConfig();
        const pick = (next: string | undefined, prev: string | undefined) => (next === undefined ? prev : next.trim() || undefined);
        const secrets: PhoneSecrets = {
          accountSid: pick(input.phone.accountSid, current.accountSid),
          authToken: pick(input.phone.authToken, current.authToken),
          apiKey: pick(input.phone.apiKey, current.apiKey),
        };
        const hasSecrets = Object.values(secrets).some(Boolean);
        const stored: StoredPhone = {
          provider: input.phone.provider ?? current.provider,
          number: input.phone.number?.trim() ?? current.number,
          ...(hasSecrets ? { secrets: this.box.encrypt(JSON.stringify(secrets)) } : {}),
        };
        this.setValue(KEYS.phone, stored);
      }
    });
    return this.get();
  }
}
