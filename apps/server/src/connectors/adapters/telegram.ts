/**
 * Telegram adapter, built on grammY with long polling (no public URL needed).
 *
 * Telegram bots cannot read chat history, so `fetchHistory` is not offered.
 * In groups with privacy mode on (the default), Telegram only delivers
 * messages that @-mention the bot, reply to it, or are commands; that is
 * exactly what the core answers anyway.
 */
import { Bot, GrammyError } from "grammy";
import type { Api } from "grammy";
import type { Message, MessageEntity } from "grammy/types";
import type { Logger } from "../../lib/logger.js";
import {
  ConnectorError,
  type Adapter,
  type AdapterOptions,
  type Attachment,
  type ChatUser,
  type IncomingMessage,
  type MessageHandler,
  type ResponseHandle,
} from "../types.js";

/** Who the bot is, as needed to recognise mentions of it and its own messages. */
export interface BotIdentity {
  id: number;
  username?: string;
}

// ---------------------------------------------------------------------------
// Mentions
// ---------------------------------------------------------------------------

export interface MentionResult {
  /** Text with the bot's @username removed and "/cmd@bot" turned into "/cmd". */
  text: string;
  mentionsBot: boolean;
}

/**
 * Remove the bot's own mention from a message and tell whether the message is
 * addressed to the bot. Works on Telegram entities, whose offsets are UTF-16
 * code units, which is also how JavaScript strings are indexed.
 *
 * Counts as addressing the bot: "@botname", a text_mention of the bot user
 * (users picked from the member list without a username), "/cmd@botname", and
 * a bare "/cmd" at the start of a group message.
 */
export function stripBotMention(
  text: string,
  entities: readonly MessageEntity[] | undefined,
  bot: BotIdentity,
  isDirect: boolean,
): MentionResult {
  const username = bot.username?.toLowerCase();
  const sorted = [...(entities ?? [])].sort((a, b) => a.offset - b.offset);
  let out = "";
  let cursor = 0;
  let mentionsBot = false;
  // After removing a mention, the next piece of text is joined with one space.
  let joinGap = false;

  const append = (piece: string) => {
    if (joinGap) {
      piece = piece.replace(/^[ \t]+/, "");
      if (!piece) return;
      if (out && !out.endsWith("\n") && !/^[\n,.:;!?]/.test(piece)) piece = " " + piece;
      joinGap = false;
    }
    out += piece;
  };
  const remove = (end: number) => {
    out = out.replace(/[ \t]+$/, "");
    cursor = end;
    joinGap = true;
  };
  const replace = (end: number, replacement: string) => {
    append(replacement);
    cursor = end;
  };

  for (const entity of sorted) {
    if (entity.offset < cursor) continue; // overlapping entity
    const end = entity.offset + entity.length;
    const piece = text.slice(entity.offset, end);

    if (entity.type === "mention") {
      if (username && piece.toLowerCase() === `@${username}`) {
        append(text.slice(cursor, entity.offset));
        remove(end);
        mentionsBot = true;
      }
    } else if (entity.type === "text_mention") {
      append(text.slice(cursor, entity.offset));
      if (entity.user.id === bot.id) {
        remove(end);
        mentionsBot = true;
      } else {
        replace(end, piece.startsWith("@") ? piece : `@${piece}`);
      }
    } else if (entity.type === "bot_command") {
      const at = piece.indexOf("@");
      if (at >= 0) {
        if (username && piece.slice(at + 1).toLowerCase() === username) {
          append(text.slice(cursor, entity.offset));
          replace(end, piece.slice(0, at));
          mentionsBot = true;
        }
      } else if (entity.offset === 0 && !isDirect) {
        mentionsBot = true;
      }
    }
  }
  append(text.slice(cursor));
  return { text: out.trim().replace(/^[,:;]\s*/, ""), mentionsBot };
}

// ---------------------------------------------------------------------------
// Message conversion
// ---------------------------------------------------------------------------

function displayName(user: { first_name: string; last_name?: string; username?: string }): string {
  return [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || user.username || "Unknown";
}

/**
 * The author of a message. Messages sent on behalf of a channel or by an
 * anonymous group admin carry a placeholder bot in `from`; the real sender is
 * the chat in `sender_chat`.
 */
export function authorOf(message: Pick<Message, "from" | "sender_chat">): ChatUser {
  const chat = message.sender_chat;
  if (chat) return { id: String(chat.id), name: chat.title ?? chat.username ?? "Unknown", isBot: false };
  const from = message.from;
  if (!from) return { id: "unknown", name: "Unknown" };
  return { id: String(from.id), name: displayName(from), isBot: from.is_bot };
}

function seconds(duration: number): string {
  return `${duration}s`;
}

/** Describe the media in a message. Files are never downloaded. */
export function describeAttachments(message: Message): Attachment[] {
  const list: Attachment[] = [];
  if (message.photo?.length) {
    const largest = message.photo[message.photo.length - 1]!;
    list.push({ name: `photo (${largest.width}x${largest.height})`, contentType: "image/jpeg", size: largest.file_size });
  }
  if (message.document) {
    const d = message.document;
    list.push({ name: d.file_name ?? "document", contentType: d.mime_type, size: d.file_size });
  }
  if (message.video) {
    const v = message.video;
    list.push({
      name: `${v.file_name ?? "video"} (${seconds(v.duration)})`,
      contentType: v.mime_type,
      size: v.file_size,
    });
  }
  if (message.video_note) {
    list.push({ name: `video message (${seconds(message.video_note.duration)})`, size: message.video_note.file_size });
  }
  if (message.audio) {
    const a = message.audio;
    const title = [a.performer, a.title].filter(Boolean).join(" - ");
    list.push({
      name: `${a.file_name ?? (title || "audio")} (${seconds(a.duration)})`,
      contentType: a.mime_type,
      size: a.file_size,
    });
  }
  if (message.voice) {
    const v = message.voice;
    list.push({ name: `voice message (${seconds(v.duration)})`, contentType: v.mime_type, size: v.file_size });
  }
  if (message.sticker) {
    const s = message.sticker;
    list.push({ name: s.emoji ? `sticker ${s.emoji}` : "sticker", size: s.file_size });
  }
  return list;
}

/**
 * Convert a Telegram message into an `IncomingMessage`, or null when it should
 * be ignored (the bot's own messages, service messages such as "user joined",
 * and content without text or media, such as polls and locations).
 */
export function toIncomingMessage(
  message: Message,
  bot: BotIdentity,
  respond: ResponseHandle,
): IncomingMessage | null {
  if (message.from?.id === bot.id) return null;
  const rawText = message.text ?? message.caption ?? "";
  const entities = message.text !== undefined ? message.entities : message.caption_entities;
  const attachments = describeAttachments(message);
  if (!rawText && attachments.length === 0) return null;

  const isDirect = message.chat.type === "private";
  const { text, mentionsBot } = stripBotMention(rawText, entities, bot, isDirect);

  // In forum topics, every message that is not a real reply points at the
  // service message that created the topic.
  const reply = message.reply_to_message;
  const replied = reply && !reply.forum_topic_created ? reply : undefined;
  const repliesToBot = replied?.from?.id === bot.id;

  const incoming: IncomingMessage = {
    platform: "telegram",
    id: String(message.message_id),
    conversationId: String(message.chat.id),
    threadId:
      message.is_topic_message && message.message_thread_id !== undefined
        ? String(message.message_thread_id)
        : undefined,
    author: authorOf(message),
    text,
    isDirect,
    mentionsBot,
    repliesToBot,
    timestamp: new Date(message.date * 1000),
    respond,
  };
  if (attachments.length) incoming.attachments = attachments;
  if (replied) {
    const repliedText =
      message.quote?.text ||
      replied.text ||
      replied.caption ||
      describeAttachments(replied)
        .map((a) => `[${a.name}]`)
        .join(" ");
    incoming.replyTo = {
      author: authorOf(replied),
      text: repliedText,
      timestamp: new Date(replied.date * 1000),
      fromBot: repliesToBot,
    };
  }
  return incoming;
}

// ---------------------------------------------------------------------------
// Markdown -> Telegram HTML
// ---------------------------------------------------------------------------

/** Escape text for Telegram HTML, which only knows &lt; &gt; &amp; &quot;. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttribute(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

const FENCE_OPEN = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const BLOCKQUOTE = /^\s{0,3}> ?/;
const HEADING = /^\s{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const LIST_ITEM = /^(\s*(?:[-*+]|\d{1,9}[.)])\s+)(.*)$/;
const LINK = /\[([^[\]]+)\]\(\s*((?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"]*")?\s*\)/y;
const AUTOLINK = /<(https?:\/\/[^\s<>]+)>/y;
const BARE_URL = /https?:\/\/[^\s<>]*[^\s<>*_~.,;:!?'")\]]/y;
const SAFE_URL = /^(?:https?:\/\/|tg:\/\/|mailto:)/i;
const CODE_LANGUAGE = /^[\w#+.-]+$/;
const ESCAPABLE = /[!-/:-@[-`{-~]/;
const WORD_CHAR = /[\p{L}\p{N}]/u;

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && WORD_CHAR.test(ch);
}

function isSpace(ch: string | undefined): boolean {
  return ch === undefined || /\s/.test(ch);
}

function runLength(text: string, start: number, ch: string): number {
  let end = start;
  while (text[end] === ch) end++;
  return end - start;
}

/** Index of the next run of exactly `length` backticks at or after `from`, or -1. */
function findBacktickRun(text: string, from: number, length: number): number {
  let j = from;
  while (j < text.length) {
    if (text[j] === "`") {
      const run = runLength(text, j, "`");
      if (run === length) return j;
      j += run;
    } else {
      j++;
    }
  }
  return -1;
}

/** Index just past the code span starting at `start`, or -1 if it is not closed. */
function codeSpanEnd(text: string, start: number): number {
  const run = runLength(text, start, "`");
  const close = findBacktickRun(text, start + run, run);
  return close < 0 ? -1 : close + run;
}

function renderCodeSpan(text: string, start: number, end: number): string {
  const run = runLength(text, start, "`");
  let code = text.slice(start + run, end - run);
  // Markdown lets "`` `x` ``" pad the code with one space on each side.
  if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
  return `<code>${escapeHtml(code)}</code>`;
}

/**
 * Try to read an emphasis span (*x*, _x_, **x**, __x__, ***x***, ~~x~~) whose
 * opening marker run starts at `start`. Returns the HTML and the index after
 * the closing marker, or null when the marker has no valid partner.
 *
 * Markers must not touch letters or digits on their outer side, so
 * snake_case_names and 2*3*4 stay literal.
 */
function readEmphasis(text: string, start: number): { html: string; end: number } | null {
  const ch = text[start]!;
  const run = runLength(text, start, ch);
  const valid = ch === "~" ? run === 2 : run <= 3;
  if (!valid || isWordChar(text[start - 1]) || isSpace(text[start + run])) return null;

  let j = start + run;
  while (j < text.length) {
    const c = text[j]!;
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "`") {
      const end = codeSpanEnd(text, j);
      j = end < 0 ? j + runLength(text, j, "`") : end;
      continue;
    }
    if (c === ch) {
      const closeRun = runLength(text, j, ch);
      if (closeRun === run && !isSpace(text[j - 1]) && !isWordChar(text[j + run])) {
        const inner = renderInline(text.slice(start + run, j));
        let html: string;
        if (ch === "~") html = `<s>${inner}</s>`;
        else if (run === 1) html = `<i>${inner}</i>`;
        else if (run === 2) html = `<b>${inner}</b>`;
        else html = `<b><i>${inner}</i></b>`;
        return { html, end: j + run };
      }
      j += closeRun;
      continue;
    }
    j++;
  }
  return null;
}

function matchAt(re: RegExp, text: string, index: number): RegExpExecArray | null {
  re.lastIndex = index;
  return re.exec(text);
}

/** Render one line of inline Markdown. Every tag is closed where it opens, so output is always well-formed. */
function renderInline(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;

    if (ch === "\\" && i + 1 < text.length && ESCAPABLE.test(text[i + 1]!)) {
      out += escapeHtml(text[i + 1]!);
      i += 2;
      continue;
    }

    if (ch === "`") {
      const end = codeSpanEnd(text, i);
      if (end >= 0) {
        out += renderCodeSpan(text, i, end);
        i = end;
      } else {
        const run = runLength(text, i, "`");
        out += text.slice(i, i + run);
        i += run;
      }
      continue;
    }

    if (ch === "[") {
      const link = matchAt(LINK, text, i);
      if (link && SAFE_URL.test(link[2]!)) {
        out += `<a href="${escapeAttribute(link[2]!)}">${renderInline(link[1]!)}</a>`;
        i += link[0].length;
        continue;
      }
    }

    if (ch === "<") {
      const auto = matchAt(AUTOLINK, text, i);
      if (auto) {
        out += escapeHtml(auto[1]!); // Telegram links bare URLs by itself.
        i += auto[0].length;
        continue;
      }
    }

    // Copy URLs untouched so underscores or asterisks in them are not read as emphasis.
    if (ch === "h" && !isWordChar(text[i - 1])) {
      const url = matchAt(BARE_URL, text, i);
      if (url) {
        out += escapeHtml(url[0]);
        i += url[0].length;
        continue;
      }
    }

    if (ch === "*" || ch === "_" || ch === "~") {
      const emphasis = readEmphasis(text, i);
      if (emphasis) {
        out += emphasis.html;
        i = emphasis.end;
      } else {
        const run = runLength(text, i, ch);
        out += text.slice(i, i + run);
        i += run;
      }
      continue;
    }

    out += escapeHtml(ch);
    i++;
  }
  return out;
}

/** Render one non-code line: headings become bold, list markers stay as typed. */
function renderLine(line: string): string {
  const heading = HEADING.exec(line);
  if (heading) {
    let title = heading[1]!;
    const wrapped = /^\*\*(.+)\*\*$/.exec(title);
    if (wrapped) title = wrapped[1]!;
    return `<b>${renderInline(title)}</b>`;
  }
  const item = LIST_ITEM.exec(line);
  if (item) return escapeHtml(item[1]!) + renderInline(item[2]!);
  return renderInline(line);
}

function renderCodeBlock(code: string, language: string): string {
  const body = escapeHtml(code);
  return CODE_LANGUAGE.test(language)
    ? `<pre><code class="language-${language}">${body}</code></pre>`
    : `<pre>${body}</pre>`;
}

/**
 * Convert the Markdown the model writes into the HTML subset Telegram accepts
 * (b, i, s, code, pre, a, blockquote). Everything else is escaped. Markers
 * without a partner are left as typed. A code fence that is never closed runs
 * to the end of the text.
 */
export function markdownToTelegramHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;

    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const isClose = (l: string) => {
        const t = l.trim();
        return t.length >= marker.length && t === marker[0]!.repeat(t.length);
      };
      const body: string[] = [];
      i++;
      while (i < lines.length && !isClose(lines[i]!)) body.push(lines[i++]!);
      i++; // the closing fence
      out.push(renderCodeBlock(body.join("\n"), fence[2]!));
      continue;
    }

    if (BLOCKQUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && BLOCKQUOTE.test(lines[i]!)) quoted.push(renderLine(lines[i++]!.replace(BLOCKQUOTE, "")));
      out.push(`<blockquote>${quoted.join("\n")}</blockquote>`);
      continue;
    }

    out.push(renderLine(line));
    i++;
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

/** True when Telegram refused a message because its HTML markup was invalid. */
export function isParseError(err: unknown): boolean {
  return err instanceof GrammyError && err.error_code === 400 && /can't parse entities/i.test(err.description);
}

export interface SendTarget {
  chatId: number;
  /** Forum topic to post in. */
  threadId?: number;
  /** Message to reply to (first chunk only). */
  replyToMessageId?: number;
}

/**
 * Send one chunk of Markdown as Telegram HTML, falling back to plain text if
 * Telegram cannot parse the markup. Telegram has no @everyone/@here or role
 * pings, so model output cannot mass-notify a chat.
 */
export async function sendChunk(api: Pick<Api, "sendMessage">, target: SendTarget, markdown: string): Promise<void> {
  const options = {
    message_thread_id: target.threadId,
    link_preview_options: { is_disabled: true },
    reply_parameters:
      target.replyToMessageId !== undefined
        ? { message_id: target.replyToMessageId, allow_sending_without_reply: true }
        : undefined,
  };
  try {
    await api.sendMessage(target.chatId, markdownToTelegramHtml(markdown), { ...options, parse_mode: "HTML" });
  } catch (err) {
    if (!isParseError(err)) throw err;
    await api.sendMessage(target.chatId, markdown, options);
  }
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/** A readable explanation for Telegram API failures while connecting or polling. */
export function telegramFailureHint(err: unknown): string | undefined {
  if (!(err instanceof GrammyError)) return undefined;
  if (err.error_code === 401 || err.error_code === 404) {
    return "Telegram rejected the token. Ask @BotFather for the token again (/mybots → your bot → API Token) and paste it here.";
  }
  if (err.error_code === 409) {
    return "Another program is already receiving messages for this Telegram bot. Stop it (or remove its webhook) and restart this connector.";
  }
  return undefined;
}

export class TelegramAdapter implements Adapter {
  readonly platform = "telegram";
  readonly maxMessageLength = 4000;
  readonly formatting =
    "Telegram. You may use simple Markdown: **bold**, *italics*, `inline code`, ``` code blocks and [links](https://example.com). No tables and no headings";
  private readonly bot: Bot;
  private readonly log: Logger;
  private readonly onStatus: AdapterOptions["onStatus"];
  private started = false;
  private stopped = false;
  accountName: string | undefined;

  constructor(options: AdapterOptions) {
    this.bot = new Bot(options.secrets.token ?? "");
    this.log = options.log;
    this.onStatus = options.onStatus;
  }

  async start(handler: MessageHandler): Promise<void> {
    if (this.started) throw new Error("The Telegram adapter is already started.");
    this.started = true;
    const bot = this.bot;
    bot.catch((err) => this.log.error("Error while handling a Telegram update:", err.error));

    try {
      await bot.init();
    } catch (err) {
      const hint = telegramFailureHint(err);
      throw hint ? new ConnectorError(hint) : err;
    }
    if (this.stopped) return;
    const identity: BotIdentity = { id: bot.botInfo.id, username: bot.botInfo.username };
    this.accountName = `@${identity.username ?? identity.id}`;

    bot.on("message", (ctx) => {
      const incoming = toIncomingMessage(ctx.message, identity, this.responder(ctx.message));
      // Not awaited: grammY handles updates one at a time and an answer can take a minute.
      if (incoming) void this.dispatch(handler, incoming);
    });

    // bot.start() only settles when polling stops, so it must not be awaited.
    bot.start({ allowed_updates: ["message"], drop_pending_updates: false }).catch((err: unknown) => {
      if (this.stopped) return;
      const hint = telegramFailureHint(err);
      this.log.error("Telegram polling stopped:", hint ?? err);
      this.onStatus("error", hint ?? "Telegram stopped delivering messages. Restart the connector to try again.");
    });
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (!this.bot.isRunning()) return;
    try {
      await this.bot.stop();
    } catch (err) {
      this.log.warn("Error while stopping Telegram polling:", (err as Error).message);
    }
  }

  private async dispatch(handler: MessageHandler, message: IncomingMessage): Promise<void> {
    try {
      await handler(message);
    } catch (err) {
      this.log.error(`Failed to handle message ${message.id}:`, err);
    }
  }

  private responder(message: Message): ResponseHandle {
    const chatId = message.chat.id;
    const threadId = message.is_topic_message ? message.message_thread_id : undefined;
    let first = true;
    return {
      send: async (chunk) => {
        await sendChunk(this.bot.api, {
          chatId,
          threadId,
          replyToMessageId: first ? message.message_id : undefined,
        }, chunk);
        first = false;
      },
      typing: async () => {
        await this.bot.api.sendChatAction(chatId, "typing", { message_thread_id: threadId });
      },
    };
  }
}
