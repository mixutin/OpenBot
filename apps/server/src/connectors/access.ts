/**
 * Who may talk to a connector bot, and when it answers. This is the single
 * gate every incoming message from every platform passes before anything
 * reaches the agent:
 *
 *   1. other bots are ignored (no bot-to-bot loops);
 *   2. allowedChannelIds: in group channels, only these channels (DMs are not
 *      channel-filtered; lock DMs with allowedUserIds);
 *   3. allowedUserIds: when non-empty, only these people; everyone else is
 *      ignored silently (in DMs they may get one short "private" notice);
 *   4. DMs are always answered; in group channels the bot answers when
 *      mentioned, when someone replies to it or writes in a thread it takes
 *      part in (requireMention, the default), or to every message when
 *      requireMention is false.
 *
 * It also holds the per-platform ID and model validation used by the API.
 */
import { MODEL_CHOICES, type ConnectorConfig, type ConnectorPlatform } from "@openbot/shared";
import type { IncomingMessage } from "./types.js";

// ---------------------------------------------------------------- the gate

export type Decision =
  | { respond: true; text: string }
  | {
      respond: false;
      reason: "bot" | "channel" | "user" | "not-addressed";
      /** Send the one-line "this bot is private" notice (rate-limited by the caller). */
      notice?: "private";
    };

export interface GateContext {
  /** The bridge knows the bot already answered in this thread. */
  inBotThread?: boolean;
}

function listed(list: readonly string[] | undefined, ...ids: (string | undefined)[]): boolean {
  if (!list?.length) return true;
  return ids.some((id) => id !== undefined && list.includes(id));
}

/** Should the bot answer this message? */
export function decide(config: ConnectorConfig, msg: IncomingMessage, gate: GateContext = {}): Decision {
  if (msg.author.isBot) return { respond: false, reason: "bot" };
  if (!msg.isDirect && !listed(config.allowedChannelIds, msg.conversationId, msg.threadId)) {
    return { respond: false, reason: "channel" };
  }
  if (!listed(config.allowedUserIds, msg.author.id)) {
    return msg.isDirect ? { respond: false, reason: "user", notice: "private" } : { respond: false, reason: "user" };
  }
  const text = msg.text.trim();
  if (msg.isDirect) return { respond: true, text };
  if (config.requireMention === false) return { respond: true, text };
  if (msg.mentionsBot || msg.repliesToBot || msg.inBotThread || gate.inBotThread) return { respond: true, text };
  return { respond: false, reason: "not-addressed" };
}

export const PRIVATE_NOTICE = "This bot is private, so it only answers the people it's set up for.";

// ---------------------------------------------------------------- IDs

export type IdKind = "user" | "channel";

interface IdRule {
  normalize(raw: string): string;
  pattern: RegExp;
  hint: string;
}

const PLATFORM_NAMES: Record<ConnectorPlatform, string> = { discord: "Discord", telegram: "Telegram", slack: "Slack" };

const RULES: Record<ConnectorPlatform, Record<IdKind, IdRule>> = {
  discord: {
    user: {
      // Accept a pasted mention like <@123…> or <@!123…>.
      normalize: (s) => s.replace(/^<@!?(\d+)>$/, "$1"),
      pattern: /^\d{17,20}$/,
      hint: "Discord user IDs are 17-20 digits. Turn on Developer Mode, right-click the person and choose Copy User ID.",
    },
    channel: {
      normalize: (s) => s.replace(/^<#(\d+)>$/, "$1"),
      pattern: /^\d{17,20}$/,
      hint: "Discord channel IDs are 17-20 digits. With Developer Mode on, right-click the channel and choose Copy Channel ID.",
    },
  },
  telegram: {
    user: {
      normalize: (s) => s,
      pattern: /^[1-9]\d{0,15}$/,
      hint: "Telegram user IDs are whole numbers, like 123456789. Message @userinfobot on Telegram to see yours.",
    },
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
      hint: "Slack user IDs start with U or W, like U012AB3CD. Open the person's profile, click ⋮ and choose Copy member ID.",
    },
    channel: {
      normalize: (s) => s.replace(/^<#([A-Za-z0-9]+)(\|[^>]*)?>$/, "$1").toUpperCase(),
      pattern: /^[CGD][A-Z0-9]{2,20}$/,
      hint: "Slack channel IDs start with C, G or D, like C012AB3CD. Open the channel details; the ID is at the bottom.",
    },
  },
};

export class IdListError extends Error {
  override name = "IdListError";
}

export const MAX_IDS = 200;

/**
 * Clean up a list of platform IDs: accepts an array or a comma/space/newline
 * separated string, trims, removes duplicates and checks every ID against the
 * platform's format. Throws IdListError with a readable message.
 */
export function normalizeIds(platform: ConnectorPlatform, kind: IdKind, input: readonly string[] | string): string[] {
  const rule = RULES[platform][kind];
  const raw = typeof input === "string" ? input.split(/[\s,;]+/) : input.flatMap((s) => s.split(/[\s,;]+/));
  const out: string[] = [];
  for (const piece of raw) {
    const trimmed = piece.trim();
    if (!trimmed) continue;
    const id = rule.normalize(trimmed);
    if (!rule.pattern.test(id)) {
      const shown = trimmed.length > 40 ? `${trimmed.slice(0, 40)}…` : trimmed;
      throw new IdListError(`"${shown}" is not a ${PLATFORM_NAMES[platform]} ${kind} ID. ${rule.hint}`);
    }
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > MAX_IDS) throw new IdListError(`At most ${MAX_IDS} ${kind} IDs can be listed.`);
  return out;
}

// ---------------------------------------------------------------- models

/** Any Claude model id Claude Code accepts, so new models work without an update. */
export const MODEL_PATTERN = /^claude-[a-z0-9.-]+$/;

export function isValidModel(model: string): boolean {
  return model.length <= 100 && (MODEL_CHOICES.some((m) => m.id === model) || MODEL_PATTERN.test(model));
}
