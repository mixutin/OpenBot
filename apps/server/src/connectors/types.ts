/**
 * Shared types between the connector core and the chat-platform adapters.
 *
 * An adapter turns platform events into `IncomingMessage`s and hands them to
 * the bridge. The bridge decides whether to answer (access.ts), asks the agent
 * through the runner, and sends the answer back through the message's
 * `ResponseHandle`.
 */
import type { ConnectorPlatform } from "@openbot/shared";
import type { Logger } from "../lib/logger.js";

/** A person (or bot) in a chat. */
export interface ChatUser {
  /** Platform-native user id. */
  id: string;
  /** Display name, used in prompts. */
  name: string;
  /** True when the author is a bot account. */
  isBot?: boolean;
}

/** A message shown to the agent as context (quoted reply, recent history). */
export interface ContextMessage {
  author: ChatUser;
  text: string;
  timestamp?: Date;
  /** True when this message was written by this bot. */
  fromBot?: boolean;
}

/** A file attached to a message. The agent sees its name only. */
export interface Attachment {
  name: string;
  url?: string;
  contentType?: string;
  size?: number;
}

/** What an adapter can do to answer one incoming message. */
export interface ResponseHandle {
  /**
   * Send one chunk of the answer (Markdown as the agent wrote it; the adapter
   * converts it to the platform's format). The bridge has already split the
   * answer to fit `Adapter.maxMessageLength`. The adapter replies in the same
   * thread/topic as the incoming message.
   */
  send(text: string): Promise<void>;
  /** Show a "typing…" indicator. Called repeatedly while the agent works. */
  typing?(): Promise<void>;
  /** Called once when the work is over (e.g. to remove a "working" reaction). */
  done?(): Promise<void>;
  /**
   * Fetch up to `limit` messages that came right before this one in the same
   * channel or thread, oldest first. Optional: Telegram bots cannot read history.
   */
  fetchHistory?(limit: number): Promise<ContextMessage[]>;
}

/** One message received from a chat platform. */
export interface IncomingMessage {
  platform: ConnectorPlatform;
  /** Platform-native message id. */
  id: string;
  /** Server / guild / workspace id, when the platform has one. */
  serverId?: string;
  /** Channel / chat id. */
  conversationId: string;
  /** Thread / topic id, when the message is inside a thread. */
  threadId?: string;
  author: ChatUser;
  /** The message text with the bot's own @-mention removed and whitespace trimmed. May be empty. */
  text: string;
  /** True for one-to-one direct messages. */
  isDirect: boolean;
  /** True when the message @-mentions the bot. */
  mentionsBot: boolean;
  /** True when the message is a reply to one of the bot's own messages. */
  repliesToBot: boolean;
  /** True when the adapter knows the message is in a thread the bot takes part in. */
  inBotThread?: boolean;
  /** The message this one replies to, if any. */
  replyTo?: ContextMessage;
  attachments?: Attachment[];
  timestamp?: Date;
  respond: ResponseHandle;
}

export type MessageHandler = (message: IncomingMessage) => Promise<void>;

/** Connection state an adapter reports after it started (reconnects, fatal errors). */
export type AdapterStatus = "connecting" | "connected" | "error";

export interface AdapterOptions {
  /** Decrypted secrets: discord/telegram { token }, slack { botToken, appToken }. */
  secrets: Record<string, string>;
  /** Name the bot uses for itself in context (the agent's name). */
  botName: string;
  log: Logger;
  /** Report connection changes after start() resolved. */
  onStatus(status: AdapterStatus, detail?: string): void;
}

/** A chat-platform integration for one bot. */
export interface Adapter {
  readonly platform: ConnectorPlatform;
  /** Longest message the platform accepts, in characters. */
  readonly maxMessageLength: number;
  /** How the agent should format answers for this platform. */
  readonly formatting: string;
  /**
   * Connect and start delivering messages to `handler`. Resolves once
   * connected; rejects with a `ConnectorError` whose message is a
   * human-readable explanation (shown to the agent's owner).
   */
  start(handler: MessageHandler): Promise<void>;
  /** Disconnect. Must be safe to call more than once. */
  stop(): Promise<void>;
  /** Display name of the bot account once connected (e.g. "Helper#1234"), for the status line. */
  readonly accountName?: string;
  /** Status line once connected, if the adapter has more to say than the account name (e.g. an invite link). */
  readonly connectedDetail?: string;
}

export type AdapterFactory = (platform: ConnectorPlatform, options: AdapterOptions) => Promise<Adapter>;

/** An error whose message is safe and useful to show to the connector's owner. */
export class ConnectorError extends Error {
  override name = "ConnectorError";
}
