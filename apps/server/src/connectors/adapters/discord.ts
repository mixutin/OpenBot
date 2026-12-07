/**
 * Discord adapter (discord.js v14). Connects through the gateway, forwards
 * every human message in servers, threads and DMs to the core, and answers as
 * a reply to the user's message.
 *
 * Needs the privileged "Message Content" intent enabled for the bot in the
 * Discord Developer Portal; without it Discord refuses the login.
 */
import {
  Client,
  Events,
  GatewayIntentBits,
  MessageReferenceType,
  OAuth2Scopes,
  Partials,
  PermissionFlagsBits,
  RESTJSONErrorCodes,
  type Message,
  type OmitPartialGroupDMChannel,
} from "discord.js";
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

/** Discord returns at most 100 messages per history request. */
const MAX_HISTORY_FETCH = 100;

/** Permissions the bot needs in a channel; used for the invite link. */
export const INVITE_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.SendMessagesInThreads,
  PermissionFlagsBits.ReadMessageHistory,
  PermissionFlagsBits.AddReactions,
];

/**
 * The parts of a discord.js `Message` the pure helpers below read. A real
 * `Message` satisfies this shape, and tests can pass plain objects.
 */
export interface DiscordMessageLike {
  id: string;
  content: string;
  createdAt: Date;
  guildId: string | null;
  author: { id: string; bot: boolean; displayName: string };
  /** Guild member of the author (carries the server nickname); null in DMs. */
  member: { displayName: string } | null;
  channel: { id: string; isThread(): boolean; isDMBased(): boolean; parentId?: string | null; ownerId?: string | null };
  reference: { messageId?: string | undefined; type: MessageReferenceType } | null;
  mentions: {
    users: ReadonlyMap<string, { displayName: string }>;
    members: ReadonlyMap<string, { displayName: string }> | null;
    roles: ReadonlyMap<string, { name: string; tags: { botId?: string } | null }>;
    channels: ReadonlyMap<string, { id: string; name?: string | null }>;
    /** Author of the message this one replies to, when Discord sent it along. */
    repliedUser: { id: string } | null;
  };
  attachments: ReadonlyMap<string, { name: string; url: string; contentType: string | null; size: number }>;
  embeds: readonly { title: string | null; description: string | null }[];
}

/** Names used to turn Discord's `<@id>`, `<#id>` and `<@&id>` tokens into readable text. */
export interface MentionNames {
  botUserId: string;
  /** Ids of the bot's own managed (integration) role. Mentioning it counts as mentioning the bot. */
  botRoleIds: ReadonlySet<string>;
  users: ReadonlyMap<string, string>;
  channels: ReadonlyMap<string, string>;
  roles: ReadonlyMap<string, string>;
}

/** Collect mention names from a message's resolved mentions. */
export function mentionNamesOf(message: DiscordMessageLike, botUserId: string): MentionNames {
  const users = new Map<string, string>();
  for (const [id, user] of message.mentions.users) users.set(id, user.displayName);
  // Members carry server nicknames, which is what people see in the client.
  for (const [id, member] of message.mentions.members ?? []) users.set(id, member.displayName);

  const channels = new Map<string, string>();
  for (const [id, channel] of message.mentions.channels) {
    if (channel.name) channels.set(id, channel.name);
  }

  const roles = new Map<string, string>();
  const botRoleIds = new Set<string>();
  for (const [id, role] of message.mentions.roles) {
    roles.set(id, role.name);
    if (role.tags?.botId === botUserId) botRoleIds.add(id);
  }
  return { botUserId, botRoleIds, users, channels, roles };
}

/**
 * True when `content` mentions the bot user (`<@id>` or the legacy `<@!id>`)
 * or the bot's managed role. @everyone and @here do not count.
 */
export function contentMentionsBot(content: string, names: Pick<MentionNames, "botUserId" | "botRoleIds">): boolean {
  for (const match of content.matchAll(/<@(!|&)?(\d+)>/g)) {
    const isRole = match[1] === "&";
    const id = match[2]!;
    if (isRole ? names.botRoleIds.has(id) : id === names.botUserId) return true;
  }
  return false;
}

/**
 * Turn Discord's mention tokens into readable text: the bot's own user and
 * role mentions become `botMentionAs` (removed by default), other users
 * become "@Name", channels "#name", roles "@role name", custom emoji
 * ":name:" and slash-command mentions "/name". Unknown ids are left as is.
 */
export function renderDiscordText(content: string, names: MentionNames, botMentionAs = ""): string {
  const isBot = (kind: string | undefined, id: string) =>
    kind === "&" ? names.botRoleIds.has(id) : id === names.botUserId;
  let text = content;
  if (!botMentionAs) {
    // "@bot, what is…" should become "what is…", not ", what is…".
    text = text.replace(/^\s*<@(!|&)?(\d+)>[\s,:]*/, (token, kind: string | undefined, id: string) =>
      isBot(kind, id) ? "" : token,
    );
  }
  return text
    .replace(
      /([ \t]*)<@(!|&)?(\d+)>([ \t]*)/g,
      (token, before: string, kind: string | undefined, id: string, after: string) => {
        if (isBot(kind, id)) {
          if (botMentionAs) return `${before}${botMentionAs}${after}`;
          // Keep one space only when the mention sat between two words.
          return before && after ? " " : "";
        }
        const name = kind === "&" ? names.roles.get(id) : names.users.get(id);
        return name ? `${before}@${name}${after}` : token;
      },
    )
    .replace(/<#(\d+)>/g, (token, id: string) => {
      const channel = names.channels.get(id);
      return channel ? `#${channel}` : token;
    })
    .replace(/<a?:(\w+):\d+>/g, ":$1:")
    .replace(/<\/([\w -]+):\d+>/g, "/$1")
    .trim();
}

/** Where a message lives: threads report their parent channel plus the thread id. */
export function locationOf(message: Pick<DiscordMessageLike, "guildId" | "channel">): {
  serverId?: string;
  conversationId: string;
  threadId?: string;
} {
  const serverId = message.guildId ?? undefined;
  const { channel } = message;
  if (channel.isThread() && channel.parentId) {
    return { serverId, conversationId: channel.parentId, threadId: channel.id };
  }
  return { serverId, conversationId: channel.id };
}

/** True when the message is a reply (Discord also uses references for forwards and pins). */
export function isReply(message: Pick<DiscordMessageLike, "reference">): boolean {
  return message.reference?.type === MessageReferenceType.Default && Boolean(message.reference.messageId);
}

export function toAttachments(message: Pick<DiscordMessageLike, "attachments">): Attachment[] {
  return [...message.attachments.values()].map((a) => ({
    name: a.name,
    url: a.url,
    contentType: a.contentType ?? undefined,
    size: a.size,
  }));
}

function authorName(message: DiscordMessageLike): string {
  return message.member?.displayName ?? message.author.displayName;
}

/**
 * A message as context for the model (replied-to message, history). Falls back
 * to embed text when there is no content (e.g. other bots' embed-only posts)
 * and lists attachments by name.
 */
export function toContextMessage(message: DiscordMessageLike, botUserId: string, botName: string): ContextMessage {
  let text = renderDiscordText(message.content, mentionNamesOf(message, botUserId), `@${botName}`);
  if (!text) {
    text = message.embeds
      .flatMap((e) => [e.title, e.description])
      .filter((part): part is string => Boolean(part))
      .join("\n");
  }
  const files = [...message.attachments.values()].map((a) => `[attachment: ${a.name}]`);
  if (files.length) text = [text, ...files].filter(Boolean).join("\n");
  return {
    author: { id: message.author.id, name: authorName(message), isBot: message.author.bot },
    text,
    timestamp: message.createdAt,
    fromBot: message.author.id === botUserId,
  };
}

/** Build the core's `IncomingMessage` from a Discord message. */
export function toIncomingMessage(
  message: DiscordMessageLike,
  context: { botUserId: string; respond: ResponseHandle; replyTo?: ContextMessage },
): IncomingMessage {
  const { botUserId, replyTo, respond } = context;
  const names = mentionNamesOf(message, botUserId);
  const reply = isReply(message);
  const attachments = toAttachments(message);
  return {
    platform: "discord",
    id: message.id,
    ...locationOf(message),
    author: { id: message.author.id, name: authorName(message), isBot: message.author.bot },
    text: renderDiscordText(message.content, names),
    isDirect: message.channel.isDMBased(),
    mentionsBot: contentMentionsBot(message.content, names),
    repliesToBot: reply && (message.mentions.repliedUser?.id === botUserId || replyTo?.fromBot === true),
    // A thread the bot started (e.g. from one of its answers) counts as a conversation with it.
    inBotThread: message.channel.isThread() && message.channel.ownerId === botUserId,
    replyTo: reply ? replyTo : undefined,
    attachments: attachments.length ? attachments : undefined,
    timestamp: message.createdAt,
    respond,
  };
}

/**
 * True when a reply failed because the message being replied to is gone, so
 * the answer can still be posted as a plain message.
 */
export function isMissingReplyTargetError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === RESTJSONErrorCodes.UnknownMessage || code === RESTJSONErrorCodes.InvalidFormBodyOrContentType;
}

/** A readable explanation for common login failures. */
export function loginFailureHint(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (/disallowed intents/i.test(message) || code === 4014) {
    return (
      "Message Content intent is disabled — turn it on in the Discord developer portal: open your app, " +
      'go to "Bot" and turn on "Message Content Intent" under "Privileged Gateway Intents".'
    );
  }
  if (code === "TokenInvalid" || code === 4004 || /authentication failed|invalid token/i.test(message)) {
    return 'Discord rejected the token. In the Discord developer portal open your app, go to "Bot", click "Reset Token" and paste the new token here.';
  }
  return undefined;
}

type ReceivedMessage = OmitPartialGroupDMChannel<Message>;

const LOGIN_TIMEOUT_MS = 30_000;

export class DiscordAdapter implements Adapter {
  readonly platform = "discord";
  readonly maxMessageLength = 2000;
  readonly formatting =
    "Discord markdown: **bold**, *italics*, `inline code`, ``` fenced code blocks ``` (with a language name), " +
    "- bullet and 1. numbered lists, > quotes, [masked links](https://example.com). " +
    "No tables (Discord does not render them); use lists instead";

  private readonly token: string;
  private readonly botName: string;
  private readonly log: Logger;
  private readonly onStatus: AdapterOptions["onStatus"];
  private client: Client | undefined;
  accountName: string | undefined;
  /** Invite link for this bot, once connected. */
  inviteUrl: string | undefined;

  get connectedDetail(): string | undefined {
    if (!this.accountName) return undefined;
    return `Connected as ${this.accountName}.${this.inviteUrl ? ` Invite it to a server: ${this.inviteUrl}` : ""}`;
  }

  constructor(options: AdapterOptions) {
    this.token = options.secrets.token ?? "";
    this.botName = options.botName;
    this.log = options.log;
    this.onStatus = options.onStatus;
  }

  async start(handler: MessageHandler): Promise<void> {
    const client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
      ],
      // DM channels are not cached before their first message, so they arrive as partials.
      partials: [Partials.Channel, Partials.Message],
      // Never ping anyone unless a send explicitly allows it.
      allowedMentions: { parse: [] },
    });
    this.client = client;

    // Without an "error" listener an emitted error would crash the process.
    client.on(Events.Error, (err) => this.log.error("Discord client error:", err));
    client.on(Events.Warn, (warning) => this.log.warn(warning));
    client.on(Events.ShardDisconnect, (event) => {
      const hint = loginFailureHint({ code: event.code });
      if (hint) this.onStatus("error", hint);
      else this.log.warn(`Disconnected from Discord (code ${event.code}).`);
    });
    client.on(Events.ShardReconnecting, () => this.onStatus("connecting", "Reconnecting to Discord…"));
    client.on(Events.ShardResume, () => this.onStatus("connected", this.connectedDetail ?? "Connected to Discord."));
    client.on(Events.MessageCreate, (message) => {
      void this.onMessage(message, handler);
    });

    const ready = new Promise<void>((resolve) => client.once(Events.ClientReady, () => resolve()));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new ConnectorError("Discord didn't answer in time. Check the server's internet connection.")), LOGIN_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      await Promise.race([Promise.all([client.login(this.token), ready]), timeout]);
    } catch (err) {
      await this.stop();
      if (err instanceof ConnectorError) throw err;
      const hint = loginFailureHint(err);
      throw hint ? new ConnectorError(hint) : err;
    } finally {
      clearTimeout(timer);
    }

    const user = client.user;
    if (user) {
      this.accountName = user.tag;
      this.inviteUrl = client.generateInvite({ scopes: [OAuth2Scopes.Bot], permissions: INVITE_PERMISSIONS });
      this.log.info(`Invite the bot to a server: ${this.inviteUrl}`);
    }
  }

  async stop(): Promise<void> {
    const client = this.client;
    if (!client) return;
    this.client = undefined;
    await client.destroy();
  }

  private async onMessage(message: ReceivedMessage, handler: MessageHandler): Promise<void> {
    try {
      const botUserId = this.client?.user?.id;
      if (!botUserId || message.author.id === botUserId) return;
      // Join notices, pins and other system messages have no question in them.
      if (message.system) return;
      // Sticker-, poll- or embed-only messages have nothing to answer.
      if (!message.content && message.attachments.size === 0) return;

      const replyTo = isReply(message) ? await this.fetchReplyTo(message, botUserId) : undefined;
      await handler(toIncomingMessage(message, { botUserId, replyTo, respond: this.responder(message, botUserId) }));
    } catch (err) {
      this.log.error(`Failed to handle message ${message.id}:`, err);
    }
  }

  /** The replied-to message. discord.js usually has it cached from the event payload. */
  private async fetchReplyTo(message: ReceivedMessage, botUserId: string): Promise<ContextMessage | undefined> {
    try {
      const referenced = await message.fetchReference();
      return toContextMessage(referenced, botUserId, this.botName);
    } catch (err) {
      this.log.debug(`Could not fetch the message ${message.id} replies to:`, (err as Error).message);
      return undefined;
    }
  }

  private responder(message: ReceivedMessage, botUserId: string): ResponseHandle {
    let first = true;
    return {
      send: async (text) => {
        if (first) {
          first = false;
          try {
            await message.reply({
              content: text,
              allowedMentions: { parse: [], repliedUser: false },
              // Post without the quote instead of failing if the user deleted their message.
              failIfNotExists: false,
            });
            return;
          } catch (err) {
            if (!isMissingReplyTargetError(err)) throw err;
          }
        }
        await message.channel.send({ content: text, allowedMentions: { parse: [] } });
      },
      typing: async () => {
        await message.channel.sendTyping();
      },
      fetchHistory: async (limit) => {
        const fetched = await message.channel.messages.fetch({
          limit: Math.min(Math.max(1, limit), MAX_HISTORY_FETCH),
          before: message.id,
        });
        return [...fetched.values()]
          .filter((m) => !m.system)
          .sort((a, b) => a.createdTimestamp - b.createdTimestamp)
          .map((m) => toContextMessage(m, botUserId, this.botName));
      },
    };
  }
}
