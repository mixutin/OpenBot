/**
 * Slack adapter: a Bolt app in Socket Mode (bot token xoxb-… + app-level
 * token xapp-…), so no public URL is needed.
 *
 * Listens to message events in channels, private channels, group DMs and
 * DMs. In channels the bot answers in a thread under the message, so each
 * thread is one conversation and follow-ups in it don't need a mention.
 * While the agent works, the message gets an 👀 reaction (Slack has no typing
 * indicator for bots).
 */
import { App, LogLevel, SocketModeReceiver } from "@slack/bolt";
import type { Logger } from "../../lib/logger.js";
import {
  ConnectorError,
  type Adapter,
  type AdapterOptions,
  type Attachment,
  type ContextMessage,
  type IncomingMessage,
  type MessageHandler,
  type ResponseHandle,
} from "../types.js";

/** The fields of a Slack message event the adapter reads. */
export interface SlackMessageLike {
  type?: string;
  subtype?: string;
  channel: string;
  channel_type?: string;
  user?: string;
  bot_id?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  /** Author of the thread's first message (only on thread replies). */
  parent_user_id?: string;
  team?: string;
  files?: { name?: string; title?: string; mimetype?: string; size?: number }[];
}

/** Message subtypes that are real messages from people. */
const ANSWERABLE_SUBTYPES = new Set([undefined, "file_share", "thread_broadcast"]);

// ---------------------------------------------------------------- text in

function unescapeSlack(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** True when the text mentions the bot user. */
export function mentionsUser(text: string, userId: string): boolean {
  return new RegExp(`<@${userId}(\\|[^>]*)?>`).test(text);
}

/**
 * Turn Slack's markup into readable text: the bot's own mention is removed,
 * other users become "@Name", channels "#name", links "label (url)",
 * special mentions "@here", and HTML entities are decoded.
 */
export function renderSlackText(text: string, botUserId: string, names: ReadonlyMap<string, string> = new Map()): string {
  let out = text.replace(new RegExp(`^\\s*<@${botUserId}(\\|[^>]*)?>[\\s,:]*`), "");
  out = out.replace(/([ \t]*)<@([UW][A-Z0-9]+)(?:\|([^>]*))?>([ \t]*)/g, (_m, before: string, id: string, label: string | undefined, after: string) => {
    if (id === botUserId) return before && after ? " " : "";
    return `${before}@${names.get(id) ?? label ?? id}${after}`;
  });
  out = out
    .replace(/<#([A-Z0-9]+)(?:\|([^>]*))?>/g, (_m, id: string, name: string | undefined) => `#${name || id}`)
    .replace(/<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g, (_m, label: string | undefined) => label ?? "@group")
    .replace(/<!date\^[^|>]*\|([^>]*)>/g, "$1")
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<(mailto:[^|>]+)\|([^>]+)>/g, "$2")
    .replace(/<((?:https?|ftp):[^|>]+)\|([^>]+)>/g, (_m, url: string, label: string) => (label === url ? url : `${label} (${url})`))
    .replace(/<((?:https?|ftp|mailto):[^>]+)>/g, "$1");
  return unescapeSlack(out).trim();
}

/** User ids mentioned in the text (to look up their names). */
export function mentionedUserIds(text: string): string[] {
  return [...new Set([...text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g)].map((m) => m[1]!))];
}

export function slackAttachments(message: Pick<SlackMessageLike, "files">): Attachment[] {
  return (message.files ?? []).map((f) => ({ name: f.name ?? f.title ?? "file", contentType: f.mimetype, size: f.size }));
}

/**
 * Where the conversation lives. In channels the bot answers in a thread under
 * the message, so a top-level channel message starts the thread `ts`.
 */
export function slackThreadOf(message: Pick<SlackMessageLike, "channel_type" | "ts" | "thread_ts">): string | undefined {
  if (message.thread_ts) return message.thread_ts;
  return message.channel_type === "im" ? undefined : message.ts;
}

/** Build the bridge's IncomingMessage from a Slack message event, or null to ignore it. */
export function toIncomingMessage(
  message: SlackMessageLike,
  context: { botUserId: string; botId?: string; authorName: string; names?: ReadonlyMap<string, string>; respond: ResponseHandle },
): IncomingMessage | null {
  if (!ANSWERABLE_SUBTYPES.has(message.subtype)) return null;
  if (message.user === context.botUserId || (context.botId && message.bot_id === context.botId)) return null;
  const raw = message.text ?? "";
  const attachments = slackAttachments(message);
  if (!raw.trim() && attachments.length === 0) return null;
  const isDirect = message.channel_type === "im";
  const incoming: IncomingMessage = {
    platform: "slack",
    id: message.ts,
    serverId: message.team,
    conversationId: message.channel,
    threadId: slackThreadOf(message),
    author: { id: message.user ?? message.bot_id ?? "unknown", name: context.authorName, isBot: Boolean(message.bot_id) },
    text: renderSlackText(raw, context.botUserId, context.names),
    isDirect,
    mentionsBot: mentionsUser(raw, context.botUserId),
    repliesToBot: Boolean(message.thread_ts && message.thread_ts !== message.ts && message.parent_user_id === context.botUserId),
    timestamp: new Date(Number(message.ts) * 1000),
    respond: context.respond,
  };
  if (attachments.length) incoming.attachments = attachments;
  return incoming;
}

// ---------------------------------------------------------------- text out

/** Escape the three characters Slack treats as markup. */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function inlineToSlack(text: string): string {
  // Code spans stay as they are (escaped); everything else is converted.
  return text
    .split(/(`[^`\n]+`)/)
    .map((part, i) => {
      if (i % 2 === 1) return escapeSlack(part);
      let s = escapeSlack(part);
      s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => `<${url}|${label.replace(/[|]/g, "/")}>`);
      s = s.replace(/\*\*\*([^*\n]+)\*\*\*/g, "\u0001_$1_\u0001");
      s = s.replace(/\*\*([^*\n]+)\*\*/g, "\u0001$1\u0001");
      s = s.replace(/__([^_\n]+)__/g, "\u0001$1\u0001");
      s = s.replace(/(^|[^\w*])\*([^*\s][^*\n]*?)\*(?![\w*])/g, "$1_$2_");
      s = s.replace(/~~([^~\n]+)~~/g, "~$1~");
      return s.replace(/\u0001/g, "*");
    })
    .join("");
}

/**
 * Convert the Markdown the agent writes into Slack mrkdwn: **bold** → *bold*,
 * *italics* → _italics_, [label](url) → <url|label>, headings become bold
 * lines and "- " / "* " bullets become "• ". Code blocks are kept.
 */
export function markdownToSlack(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      out.push(line.trim().startsWith("~~~") ? "```" : line.replace(/^(\s*)```.*$/, "$1```"));
      continue;
    }
    if (inFence) {
      out.push(escapeSlack(line));
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      out.push(`*${inlineToSlack(heading[1]!.replace(/^\*\*(.+)\*\*$/, "$1"))}*`);
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      out.push(`${bullet[1]}• ${inlineToSlack(bullet[2]!)}`);
      continue;
    }
    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quote) {
      out.push(`> ${inlineToSlack(quote[1]!)}`);
      continue;
    }
    out.push(inlineToSlack(line));
  }
  return out.join("\n");
}

// ---------------------------------------------------------------- errors

function slackErrorCode(err: unknown): string | undefined {
  const data = (err as { data?: { error?: unknown } } | null)?.data;
  return typeof data?.error === "string" ? data.error : undefined;
}

/** A readable explanation for Slack failures while connecting. */
export function slackFailureHint(err: unknown, step: "bot" | "app"): string | undefined {
  const code = slackErrorCode(err);
  if (!code) return undefined;
  if (["invalid_auth", "not_authed", "token_revoked", "token_expired"].includes(code)) {
    return step === "bot"
      ? "Slack rejected the bot token (xoxb-…). Copy it again from OAuth & Permissions in your Slack app, after installing the app to your workspace."
      : "Slack rejected the app-level token (xapp-…). Create one under Basic Information → App-Level Tokens with the connections:write scope.";
  }
  if (code === "not_allowed_token_type") {
    return step === "bot"
      ? "That token isn't a bot token. Use the Bot User OAuth Token (xoxb-…)."
      : "The app-level token must be an xapp-… token with the connections:write scope.";
  }
  if (code === "account_inactive" || code === "team_disabled" || code === "user_removed_from_team") {
    return "Slack says this app's workspace or bot user is no longer active. Reinstall the app to your workspace.";
  }
  return `Slack refused the connection (${code}). Check that Socket Mode is turned on for the app.`;
}

// ---------------------------------------------------------------- adapter

const NAME_TTL_MS = 3600_000;
const CONNECT_TIMEOUT_MS = 30_000;

/** Bolt's logger interface, forwarding to ours (which redacts secrets). */
function boltLogger(log: Logger) {
  let level = LogLevel.WARN;
  return {
    debug: (...msg: unknown[]) => log.debug(...msg),
    info: (...msg: unknown[]) => log.debug(...msg),
    warn: (...msg: unknown[]) => log.warn(...msg),
    error: (...msg: unknown[]) => log.error(...msg),
    setLevel: (l: LogLevel) => {
      level = l;
    },
    getLevel: () => level,
    setName: () => undefined,
  };
}

export class SlackAdapter implements Adapter {
  readonly platform = "slack";
  readonly maxMessageLength = 3500;
  readonly formatting =
    "Slack. Write simple Markdown: **bold**, *italics*, `inline code`, ``` code blocks ```, - bullet lists and [links](https://example.com); " +
    "it is converted to Slack's format. No tables and no headings";
  private readonly log: Logger;
  private readonly options: AdapterOptions;
  private app: App | undefined;
  private receiver: SocketModeReceiver | undefined;
  private botUserId = "";
  private botId: string | undefined;
  private readonly names = new Map<string, { name: string; at: number }>();
  private stopped = false;
  accountName: string | undefined;

  constructor(options: AdapterOptions) {
    this.options = options;
    this.log = options.log;
  }

  async start(handler: MessageHandler): Promise<void> {
    const { botToken = "", appToken = "" } = this.options.secrets;
    const logger = boltLogger(this.log);
    const receiver = new SocketModeReceiver({ appToken, logger, logLevel: LogLevel.WARN });
    const app = new App({ token: botToken, receiver, logger, logLevel: LogLevel.WARN, deferInitialization: true });
    this.receiver = receiver;
    this.app = app;
    app.error(async (err) => this.log.error("Slack app error:", err));

    try {
      await app.init();
      const auth = await app.client.auth.test();
      this.botUserId = String(auth.user_id ?? "");
      this.botId = auth.bot_id ? String(auth.bot_id) : undefined;
      this.accountName = `@${auth.user ?? "bot"}${auth.team ? ` in ${auth.team}` : ""}`;
    } catch (err) {
      await this.stop();
      const hint = slackFailureHint(err, "bot");
      throw hint ? new ConnectorError(hint) : err;
    }

    app.event("message", async ({ event }) => {
      void this.onMessage(event as unknown as SlackMessageLike, handler);
    });

    const client = receiver.client;
    client.on("reconnecting", () => {
      if (!this.stopped) this.options.onStatus("connecting", "Reconnecting to Slack…");
    });
    client.on("connected", () => {
      if (!this.stopped) this.options.onStatus("connected", `Connected as ${this.accountName}.`);
    });

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        app.start(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new ConnectorError("Slack didn't accept the Socket Mode connection in time. Check that Socket Mode is on and the app-level token is right.")),
            CONNECT_TIMEOUT_MS,
          );
          timer.unref?.();
        }),
      ]);
    } catch (err) {
      await this.stop();
      if (err instanceof ConnectorError) throw err;
      const hint = slackFailureHint(err, "app");
      throw hint ? new ConnectorError(hint) : err;
    } finally {
      clearTimeout(timer);
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const app = this.app;
    this.app = undefined;
    if (!app) return;
    try {
      await app.stop();
    } catch (err) {
      this.log.debug("Error while stopping Slack:", (err as Error).message);
    }
  }

  private async onMessage(event: SlackMessageLike, handler: MessageHandler): Promise<void> {
    try {
      if (!this.botUserId || this.stopped) return;
      if (!ANSWERABLE_SUBTYPES.has(event.subtype) || event.user === this.botUserId) return;
      const ids = mentionedUserIds(event.text ?? "").filter((id) => id !== this.botUserId);
      const names = new Map<string, string>();
      for (const id of ids) names.set(id, await this.userName(id));
      const authorName = event.user ? await this.userName(event.user) : "Unknown";
      const incoming = toIncomingMessage(event, {
        botUserId: this.botUserId,
        botId: this.botId,
        authorName,
        names,
        respond: this.responder(event),
      });
      if (incoming) await handler(incoming);
    } catch (err) {
      this.log.error(`Failed to handle Slack message ${event.ts}:`, err);
    }
  }

  private async userName(id: string): Promise<string> {
    const cached = this.names.get(id);
    if (cached && Date.now() - cached.at < NAME_TTL_MS) return cached.name;
    let name = id;
    try {
      const res = await this.app!.client.users.info({ user: id });
      const u = res.user;
      name = u?.profile?.display_name || u?.real_name || u?.name || id;
    } catch (err) {
      this.log.debug(`Could not look up Slack user ${id}:`, (err as Error).message);
    }
    if (this.names.size > 5000) this.names.clear();
    this.names.set(id, { name, at: Date.now() });
    return name;
  }

  private responder(event: SlackMessageLike): ResponseHandle {
    const channel = event.channel;
    const threadTs = slackThreadOf(event);
    let reacted = false;
    return {
      send: async (markdown) => {
        const app = this.app;
        if (!app) return;
        await app.client.chat.postMessage({
          channel,
          text: markdownToSlack(markdown),
          thread_ts: threadTs,
          mrkdwn: true,
          unfurl_links: false,
          unfurl_media: false,
        });
      },
      typing: async () => {
        if (reacted || !this.app) return;
        reacted = true;
        await this.app.client.reactions.add({ channel, timestamp: event.ts, name: "eyes" });
      },
      done: async () => {
        if (!reacted || !this.app) return;
        await this.app.client.reactions.remove({ channel, timestamp: event.ts, name: "eyes" });
      },
      fetchHistory: async (limit) => {
        const app = this.app;
        if (!app) return [];
        const res = event.thread_ts
          ? await app.client.conversations.replies({ channel, ts: event.thread_ts, latest: event.ts, inclusive: false, limit: limit + 1 })
          : await app.client.conversations.history({ channel, latest: event.ts, inclusive: false, limit });
        const messages = ((res.messages ?? []) as SlackMessageLike[])
          .filter((m) => m.ts !== event.ts && Number(m.ts) < Number(event.ts) && (m.text ?? "").trim())
          .sort((a, b) => Number(a.ts) - Number(b.ts))
          .slice(-limit);
        const out: ContextMessage[] = [];
        for (const m of messages) {
          const fromBot = m.user === this.botUserId || (this.botId !== undefined && m.bot_id === this.botId);
          const names = new Map<string, string>();
          for (const id of mentionedUserIds(m.text ?? "")) if (id !== this.botUserId) names.set(id, await this.userName(id));
          out.push({
            author: { id: m.user ?? m.bot_id ?? "unknown", name: m.user ? await this.userName(m.user) : "a bot", isBot: Boolean(m.bot_id) },
            text: renderSlackText(m.text ?? "", this.botUserId, names),
            timestamp: new Date(Number(m.ts) * 1000),
            fromBot,
          });
        }
        return out;
      },
    };
  }
}
