/** Request validation for connector routes: input shape, per-platform config and secrets. */
import type { ConnectorConfig, ConnectorPlatform } from "@openbot/shared";
import { z } from "zod";
import { badRequest } from "../lib/errors.js";
import { IdListError, isValidModel, normalizeIds } from "./access.js";

export const PLATFORMS = ["discord", "telegram", "slack"] as const satisfies readonly ConnectorPlatform[];

const idList = z.union([z.array(z.string().max(200)).max(1000), z.string().max(50_000)]).nullable().optional();

const configSchema = z.object({
  allowedUserIds: idList,
  allowedChannelIds: idList,
  model: z.string().trim().max(100).nullable().optional(),
  requireMention: z.boolean().nullable().optional(),
});

const secretsSchema = z.record(z.string().max(64), z.string().max(1000));

export const createSchema = z.object({
  platform: z.enum(PLATFORMS, "Pick discord, telegram or slack."),
  enabled: z.boolean().optional(),
  secrets: secretsSchema.optional(),
  config: configSchema.optional(),
});

export const patchSchema = z.object({
  platform: z.enum(PLATFORMS, "Pick discord, telegram or slack.").optional(),
  enabled: z.boolean().optional(),
  secrets: secretsSchema.optional(),
  config: configSchema.optional(),
});

export type ConfigPatch = z.output<typeof configSchema>;

/** Apply a config patch to the current config. null or "" clears a setting. */
export function resolveConfig(platform: ConnectorPlatform, current: ConnectorConfig, patch: ConfigPatch | undefined): ConnectorConfig {
  const next: ConnectorConfig = { ...current };
  if (!patch) return next;
  for (const key of ["allowedUserIds", "allowedChannelIds"] as const) {
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null) {
      delete next[key];
      continue;
    }
    try {
      const ids = normalizeIds(platform, key === "allowedUserIds" ? "user" : "channel", value);
      if (ids.length) next[key] = ids;
      else delete next[key];
    } catch (err) {
      if (err instanceof IdListError) throw badRequest(`${key}: ${err.message}`);
      throw err;
    }
  }
  if (patch.model !== undefined) {
    if (!patch.model) delete next.model;
    else if (!isValidModel(patch.model)) {
      throw badRequest(`model: "${patch.model}" is not a Claude model id. Use one like claude-sonnet-5-5, or leave it empty to use the agent's model.`);
    } else next.model = patch.model;
  }
  if (patch.requireMention !== undefined) {
    if (patch.requireMention === null) delete next.requireMention;
    else next.requireMention = patch.requireMention;
  }
  return next;
}

// ---------------------------------------------------------------- secrets

interface SecretRule {
  key: string;
  pattern: RegExp;
  clean(value: string): string;
  message: string;
}

const SECRET_RULES: Record<ConnectorPlatform, SecretRule[]> = {
  discord: [
    {
      key: "token",
      pattern: /^[A-Za-z0-9_.-]{50,200}$/,
      clean: (v) => v.trim().replace(/^Bot\s+/i, ""),
      message: "That doesn't look like a Discord bot token. Copy it from the Bot page of your app in the Discord developer portal (Reset Token).",
    },
  ],
  telegram: [
    {
      key: "token",
      pattern: /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/,
      clean: (v) => v.trim(),
      message: "That doesn't look like a Telegram bot token. BotFather gives it to you, like 123456789:AAE…",
    },
  ],
  slack: [
    {
      key: "botToken",
      pattern: /^xoxb-[A-Za-z0-9-]{10,250}$/,
      clean: (v) => v.trim(),
      message: "The Slack bot token starts with xoxb-. Find it under OAuth & Permissions in your Slack app.",
    },
    {
      key: "appToken",
      pattern: /^xapp-[A-Za-z0-9-]{10,250}$/,
      clean: (v) => v.trim(),
      message: "The Slack app-level token starts with xapp-. Create it under Basic Information → App-Level Tokens with the connections:write scope.",
    },
  ],
};

export function requiredSecretKeys(platform: ConnectorPlatform): string[] {
  return SECRET_RULES[platform].map((r) => r.key);
}

/** All secrets the platform needs are set. */
export function secretsComplete(platform: ConnectorPlatform, secrets: Record<string, string>): boolean {
  return SECRET_RULES[platform].every((r) => Boolean(secrets[r.key]));
}

/** Apply a secrets patch: a value sets the key, "" removes it, keys left out stay. */
export function resolveSecrets(
  platform: ConnectorPlatform,
  current: Record<string, string>,
  patch: Record<string, string> | undefined,
): Record<string, string> {
  const next = { ...current };
  if (!patch) return next;
  const rules = SECRET_RULES[platform];
  for (const [key, raw] of Object.entries(patch)) {
    const rule = rules.find((r) => r.key === key);
    if (!rule) throw badRequest(`secrets.${key}: ${platform} connectors take ${rules.map((r) => r.key).join(" and ")}.`);
    const value = rule.clean(raw);
    if (!value) {
      delete next[key];
      continue;
    }
    if (!rule.pattern.test(value)) throw badRequest(`secrets.${key}: ${rule.message}`);
    next[key] = value;
  }
  return next;
}
