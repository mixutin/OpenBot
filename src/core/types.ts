/**
 * Shared types between the bot core and the chat-platform adapters.
 *
 * An adapter turns platform events into `IncomingMessage`s and hands them to
 * the core. The core decides whether to answer, asks Claude Code, and sends the
 * answer back through the message's `ResponseHandle`.
 */

/** A person (or bot) in a chat. */
export interface ChatUser {
  /** Platform-native user id. */
  id: string;
  /** Display name, used in prompts. */
  name: string;
  /** True when the author is a bot account. */
  isBot?: boolean;
}

/** A message shown to the model as context (quoted reply, recent history). */
export interface ContextMessage {
  author: ChatUser;
  text: string;
  timestamp?: Date;
  /** True when this message was written by OpenBot itself. */
  fromBot?: boolean;
}

/** A file attached to a message. The model sees its name and link only. */
export interface Attachment {
  name: string;
  url?: string;
  contentType?: string;
  size?: number;
}

/** What an adapter can do to answer one incoming message. */
export interface ResponseHandle {
  /**
   * Send one chunk of the answer. The core has already split the answer to
   * fit `Adapter.maxMessageLength`. The adapter should reply in the same
   * thread/topic as the incoming message (and quote it where that is the
   * platform's convention for the first chunk).
   */
  send(text: string): Promise<void>;
  /**
   * Show a "typing…" indicator. The core calls this repeatedly (every few
   * seconds) while Claude is working. Optional.
   */
  typing?(): Promise<void>;
  /**
   * Fetch up to `limit` messages that came right before this one in the same
   * channel or thread, oldest first. Optional: some platforms (Telegram) do not
   * let bots read history.
   */
  fetchHistory?(limit: number): Promise<ContextMessage[]>;
}

/** One message received from a chat platform. */
export interface IncomingMessage {
  /** Adapter name, e.g. "discord". */
  platform: string;
  /** Platform-native message id. */
  id: string;
  /** Server / guild / workspace id, when the platform has one. */
  serverId?: string;
  /** Channel / chat id. */
  conversationId: string;
  /** Thread / topic id, when the message is inside a thread. */
  threadId?: string;
  author: ChatUser;
  /**
   * The message text with the bot's own @-mention removed and whitespace
   * trimmed. May be empty (e.g. someone replied to a post with just "@bot").
   */
  text: string;
  /** True for one-to-one direct messages. */
  isDirect: boolean;
  /** True when the message @-mentions the bot. */
  mentionsBot: boolean;
  /** True when the message is a reply to one of the bot's own messages. */
  repliesToBot: boolean;
  /** The message this one replies to, if any ("@bot is this true?"). */
  replyTo?: ContextMessage;
  attachments?: Attachment[];
  timestamp?: Date;
  respond: ResponseHandle;
}

export type MessageHandler = (message: IncomingMessage) => Promise<void>;

/** A chat-platform integration. */
export interface Adapter {
  /** Short lowercase name, e.g. "discord". Used in config, logs and ids. */
  readonly platform: string;
  /** Longest message the platform accepts, in characters. */
  readonly maxMessageLength: number;
  /**
   * How the model should format answers for this platform, e.g.
   * "Discord markdown" or "plain text, no markdown". Goes into the prompt.
   */
  readonly formatting: string;
  /** Connect and start delivering messages to `handler`. */
  start(handler: MessageHandler): Promise<void>;
  /** Disconnect. Must be safe to call more than once. */
  stop(): Promise<void>;
}

/** Answer from the AI backend. */
export interface BrainAnswer {
  text: string;
  /** Backend session id to resume the conversation next time. */
  sessionId?: string;
  /** Estimated cost of this answer in USD, when known. */
  costUsd?: number;
}

export interface BrainRequest {
  /** The user turn to send. */
  prompt: string;
  /** System prompt for a new session (ignored by backends when resuming, if they keep their own). */
  systemPrompt: string;
  /** Session to resume, if the conversation already has one. */
  resumeSessionId?: string;
  /** Aborts the request. */
  signal?: AbortSignal;
}

/** The AI backend. `ClaudeCodeBrain` is the real one; tests use a fake. */
export interface Brain {
  ask(request: BrainRequest): Promise<BrainAnswer>;
}
