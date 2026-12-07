/**
 * Connector helpers for the agent panel and the connector dialog. The ID rules
 * mirror apps/server/src/connectors/access.ts so mistakes show before saving;
 * the server checks again.
 */
import type { AgentConnector, ConnectorPlatform } from "@openbot/shared";

export const PLATFORMS: ConnectorPlatform[] = ["discord", "telegram", "slack"];

export const PLATFORM_NAME: Record<ConnectorPlatform, string> = { discord: "Discord", telegram: "Telegram", slack: "Slack" };

export type IdKind = "user" | "channel";

interface IdRule {
  normalize(raw: string): string;
  pattern: RegExp;
  hint: string;
}

const RULES: Record<ConnectorPlatform, Record<IdKind, IdRule>> = {
  discord: {
    user: {
      normalize: (s) => s.replace(/^<@!?(\d+)>$/, "$1"),
      pattern: /^\d{17,20}$/,
      hint: "Discord user IDs are 17-20 digits.",
    },
    channel: {
      normalize: (s) => s.replace(/^<#(\d+)>$/, "$1"),
      pattern: /^\d{17,20}$/,
      hint: "Discord channel IDs are 17-20 digits.",
    },
  },
  telegram: {
    user: { normalize: (s) => s, pattern: /^[1-9]\d{0,15}$/, hint: "Telegram user IDs are whole numbers, like 123456789." },
    channel: {
      normalize: (s) => s,
      pattern: /^-?[1-9]\d{0,19}$/,
      hint: "Telegram chat IDs are whole numbers; groups are negative, like -1001234567890.",
    },
  },
  slack: {
    user: {
      normalize: (s) => s.replace(/^<@([A-Za-z0-9]+)(\|[^>]*)?>$/, "$1").toUpperCase(),
      pattern: /^[UW][A-Z0-9]{2,20}$/,
      hint: "Slack member IDs start with U or W, like U012AB3CD.",
    },
    channel: {
      normalize: (s) => s.replace(/^<#([A-Za-z0-9]+)(\|[^>]*)?>$/, "$1").toUpperCase(),
      pattern: /^[CGD][A-Z0-9]{2,20}$/,
      hint: "Slack channel IDs start with C, G or D, like C012AB3CD.",
    },
  },
};

export const MAX_IDS = 200;

export function idPlaceholder(platform: ConnectorPlatform, kind: IdKind): string {
  if (platform === "discord") return kind === "user" ? "123456789012345678" : "987654321098765432";
  if (platform === "telegram") return kind === "user" ? "123456789" : "-1001234567890";
  return kind === "user" ? "U012AB3CD" : "C012AB3CD";
}

/** Split pasted text into IDs (commas, spaces, semicolons or new lines). */
export function splitIds(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface CheckedId {
  value: string;
  valid: boolean;
}

export function checkId(platform: ConnectorPlatform, kind: IdKind, raw: string): CheckedId {
  const rule = RULES[platform][kind];
  const value = rule.normalize(raw.trim());
  return { value, valid: rule.pattern.test(value) };
}

/** A readable message for the first invalid ID, or null. */
export function idError(platform: ConnectorPlatform, kind: IdKind, ids: string[]): string | null {
  const bad = ids.filter((id) => !checkId(platform, kind, id).valid);
  if (bad.length === 0) return ids.length > MAX_IDS ? `List at most ${MAX_IDS} IDs.` : null;
  const shown = bad[0]!.length > 40 ? `${bad[0]!.slice(0, 40)}…` : bad[0]!;
  const rest = bad.length > 1 ? ` ${bad.length - 1} more ${bad.length === 2 ? "ID needs" : "IDs need"} fixing too.` : "";
  return `"${shown}" is not a ${PLATFORM_NAME[platform]} ${kind === "user" ? (platform === "slack" ? "member" : "user") : "channel"} ID. ${RULES[platform][kind].hint}${rest}`;
}

/** Same pattern as the server: any Claude model id Claude Code accepts. */
export const MODEL_PATTERN = /^claude-[a-z0-9.-]+$/;

const INVITE_RE = /https:\/\/(?:discord\.com|discordapp\.com)\/(?:api\/)?oauth2\/authorize\S*/;

/** Split a status detail into text and the Discord invite link it may carry. */
export function splitDetail(detail: string | undefined): { text: string; invite: string | null } {
  if (!detail) return { text: "", invite: null };
  const m = detail.match(INVITE_RE);
  if (!m) return { text: detail, invite: null };
  const invite = m[0].replace(/[.,)]+$/, "");
  const text = detail
    .replace(m[0], "")
    .replace(/\s*Invite it to a server:\s*$/i, "")
    .trim();
  return { text, invite };
}

export function statusLabel(c: AgentConnector): { label: string; tone: "" | "success" | "brass" | "danger" } {
  if (!c.enabled) return { label: "Off", tone: "" };
  if (!c.configured) return { label: "Needs a token", tone: "danger" };
  switch (c.status) {
    case "connected":
      return { label: "Connected", tone: "success" };
    case "connecting":
      return { label: "Connecting", tone: "brass" };
    case "error":
      return { label: "Error", tone: "danger" };
    default:
      return { label: "Stopped", tone: "" };
  }
}

/** Who may talk to the bot, in a few words. */
export function accessSummary(c: AgentConnector): string {
  const people = c.config.allowedUserIds?.length ?? 0;
  const channels = c.config.allowedChannelIds?.length ?? 0;
  const who = people ? `Only ${people} ${people === 1 ? "person" : "people"}` : "Open to anyone";
  const where = channels ? `in ${channels} ${channels === 1 ? "channel" : "channels"}` : "";
  return [who, where].filter(Boolean).join(", ");
}
