/**
 * The bot core: decides whether to answer a message, enforces access and rate
 * limits, keeps per-conversation memory, asks the brain and posts the answer.
 * Platform details live in the adapters.
 */
import { chunkMessage } from "./chunk.js";
import type { Config } from "./config.js";
import { BrainError } from "./claude.js";
import { KeyedMutex, QueueFullError, RateLimiter, Semaphore } from "./limits.js";
import type { Logger } from "../lib/logger.js";
import { buildSystemPrompt, buildUserPrompt } from "./prompt.js";
import type { PersonaMode, SessionStore } from "./sessions.js";
import type { Adapter, Brain, ContextMessage, IncomingMessage } from "./types.js";

const TYPING_INTERVAL_MS = 7000;

export interface BotStats {
  startedAt: Date;
  received: number;
  answered: number;
  failed: number;
  rateLimited: number;
  costUsd: number;
}

export interface BotDeps {
  config: Config;
  brain: Brain;
  sessions: SessionStore;
  log: Logger;
  now?: () => number;
}

export type Decision =
  | { respond: false; reason: string }
  | { respond: true; text: string };

function scoped(platform: string, id: string): string {
  return `${platform}:${id}`;
}

/** Does `list` contain "platform:id" or "platform:*"? */
function listHas(list: string[], platform: string, id: string | undefined): boolean {
  if (id === undefined) return false;
  return list.includes(scoped(platform, id)) || list.includes(scoped(platform, "*"));
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class Bot {
  readonly stats: BotStats;
  private readonly config: Config;
  private readonly brain: Brain;
  private readonly sessions: SessionStore;
  private readonly log: Logger;
  private readonly limiter: RateLimiter;
  private readonly semaphore: Semaphore;
  private readonly mutex = new KeyedMutex();
  private readonly limitNoticeAt = new Map<string, number>();
  private readonly inFlight = new Set<AbortController>();
  private readonly adapters = new Map<string, Adapter>();
  private readonly now: () => number;
  private stopping = false;

  constructor(deps: BotDeps) {
    this.config = deps.config;
    this.brain = deps.brain;
    this.sessions = deps.sessions;
    this.log = deps.log;
    this.now = deps.now ?? Date.now;
    const l = this.config.limits;
    this.limiter = new RateLimiter(
      [
        { limit: l.perUserPerMinute, ms: 60_000 },
        { limit: l.perUserPerDay, ms: 86_400_000 },
      ],
      this.now,
    );
    this.semaphore = new Semaphore(l.maxConcurrent, l.maxQueue);
    this.stats = { startedAt: new Date(this.now()), received: 0, answered: 0, failed: 0, rateLimited: 0, costUsd: 0 };
  }

  /** Connect an adapter and route its messages here. */
  async addAdapter(adapter: Adapter): Promise<void> {
    this.adapters.set(adapter.platform, adapter);
    await adapter.start((msg) => this.handle(msg, adapter));
    this.log.info(`${adapter.platform}: connected`);
  }

  /** Disconnect all adapters, cancel running replies and save state. */
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    for (const c of this.inFlight) c.abort();
    await Promise.allSettled([...this.adapters.values()].map((a) => a.stop()));
    this.sessions.flush();
  }

  /** Memory key for a message, per `behavior.sessionScope`. */
  sessionKey(msg: IncomingMessage): string {
    const parts = [msg.platform, msg.serverId ?? "-", msg.conversationId, msg.threadId ?? "-"];
    if (this.config.behavior.sessionScope === "user" || msg.isDirect) parts.push(msg.author.id);
    return parts.join(":");
  }

  isAdmin(msg: IncomingMessage): boolean {
    return listHas(this.config.access.admins, msg.platform, msg.author.id);
  }

  /** Whether the bot should answer, and the question text with any trigger word removed. */
  decide(msg: IncomingMessage): Decision {
    const b = this.config.behavior;
    const a = this.config.access;
    if (msg.author.isBot && b.ignoreBots) return { respond: false, reason: "author is a bot" };
    if (listHas(a.blockUsers, msg.platform, msg.author.id)) return { respond: false, reason: "user blocked" };
    if (a.allowUsers.length && !listHas(a.allowUsers, msg.platform, msg.author.id) && !this.isAdmin(msg)) {
      return { respond: false, reason: "user not in allowUsers" };
    }
    if (!msg.isDirect) {
      if (a.allowServers.length && !listHas(a.allowServers, msg.platform, msg.serverId)) {
        return { respond: false, reason: "server not in allowServers" };
      }
      if (
        a.allowConversations.length &&
        !listHas(a.allowConversations, msg.platform, msg.conversationId) &&
        !listHas(a.allowConversations, msg.platform, msg.threadId)
      ) {
        return { respond: false, reason: "conversation not in allowConversations" };
      }
    }

    let text = msg.text.trim();
    if (msg.isDirect) {
      if (!b.respondToDirectMessages) return { respond: false, reason: "direct messages disabled" };
      return { respond: true, text };
    }
    if (msg.mentionsBot && b.respondToMentions) return { respond: true, text };
    if (msg.repliesToBot && b.respondToReplies) return { respond: true, text };
    for (const word of b.triggerWords) {
      const re = new RegExp(`^\\s*${escapeRegExp(word)}\\b[\\s,:!?.-]*`, "i");
      if (re.test(text)) {
        text = text.replace(re, "").trim();
        return { respond: true, text };
      }
    }
    return { respond: false, reason: "not addressed to the bot" };
  }

  /** Entry point for every message from every adapter. */
  async handle(msg: IncomingMessage, adapter: Pick<Adapter, "maxMessageLength" | "formatting">): Promise<void> {
    if (this.stopping) return;
    const decision = this.decide(msg);
    if (!decision.respond) {
      this.log.debug(`ignore ${msg.platform}/${msg.id}: ${decision.reason}`);
      return;
    }
    this.stats.received++;
    const key = this.sessionKey(msg);

    try {
      const command = this.parseCommand(decision.text);
      if (command) {
        await this.runCommand(command.name, command.arg, msg, key, adapter);
        return;
      }

      if (!this.isAdmin(msg)) {
        const wait = this.limiter.take(scoped(msg.platform, msg.author.id));
        if (wait > 0) {
          this.stats.rateLimited++;
          await this.noticeOnce(msg, `limit:${scoped(msg.platform, msg.author.id)}`, wait, adapter);
          return;
        }
      }

      await this.semaphore.run(() => this.mutex.run(key, () => this.answer(msg, decision.text, key, adapter)));
    } catch (err) {
      if (err instanceof QueueFullError) {
        this.stats.rateLimited++;
        await this.safeSend(msg, "I'm swamped right now. Try again in a minute.", adapter);
        return;
      }
      this.stats.failed++;
      this.log.error(`Failed to answer ${msg.platform}/${msg.id}:`, err);
      await this.safeSend(msg, this.userFacingError(err), adapter);
    }
  }

  private async answer(
    msg: IncomingMessage,
    text: string,
    key: string,
    adapter: Pick<Adapter, "maxMessageLength" | "formatting">,
  ): Promise<void> {
    if (this.stopping) return;
    const stopTyping = this.startTyping(msg);
    const controller = new AbortController();
    this.inFlight.add(controller);
    try {
      let history: ContextMessage[] = [];
      const n = this.config.behavior.historyMessages;
      if (n > 0 && msg.respond.fetchHistory) {
        try {
          history = await msg.respond.fetchHistory(n);
        } catch (err) {
          this.log.debug(`${msg.platform}: could not fetch history:`, (err as Error).message);
        }
      }
      const session = this.sessions.get(key);
      const prompt = buildUserPrompt({ ...msg, text }, { history, now: new Date(this.now()) });
      const systemPrompt = this.systemPromptFor(session.mode, adapter.formatting);
      this.log.info(
        `${msg.platform}: answering ${msg.author.name} (${msg.author.id}) in ${msg.conversationId}${session.sessionId ? " [continuing]" : ""}`,
      );
      const started = this.now();
      const answer = await this.brain.ask({
        prompt,
        systemPrompt,
        resumeSessionId: session.sessionId,
        signal: controller.signal,
      });
      this.sessions.set(key, {
        mode: session.mode,
        sessionId: answer.sessionId ?? session.sessionId,
        updatedAt: this.now(),
        turns: session.turns + 1,
      });
      if (answer.costUsd) this.stats.costUsd += answer.costUsd;
      stopTyping();
      const reply = answer.text.trim() || "(I came up empty on that one. Try rephrasing?)";
      await this.sendChunks(msg, reply, adapter);
      this.stats.answered++;
      this.log.info(
        `${msg.platform}: answered in ${((this.now() - started) / 1000).toFixed(1)}s` +
          (answer.costUsd !== undefined ? `, ~$${answer.costUsd.toFixed(4)}` : ""),
      );
    } finally {
      stopTyping();
      this.inFlight.delete(controller);
    }
  }

  systemPromptFor(mode: PersonaMode, formatting: string): string {
    return buildSystemPrompt({
      botName: this.config.botName,
      mode,
      webTools: this.config.claude.tools.length > 0,
      formatting,
      maxReplyChars: this.config.behavior.maxReplyChars,
      extraInstructions: this.config.persona.extraInstructions,
      override: this.config.persona.systemPrompt,
    });
  }

  private startTyping(msg: IncomingMessage): () => void {
    const typing = msg.respond.typing?.bind(msg.respond);
    if (!typing) return () => {};
    let stopped = false;
    const tick = () => {
      if (!stopped) typing().catch(() => undefined);
    };
    tick();
    const timer = setInterval(tick, TYPING_INTERVAL_MS);
    timer.unref?.();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  private async sendChunks(msg: IncomingMessage, text: string, adapter: Pick<Adapter, "maxMessageLength">): Promise<void> {
    const chunks = chunkMessage(text, {
      maxLength: adapter.maxMessageLength,
      maxTotal: this.config.behavior.maxReplyChars,
    });
    for (const chunk of chunks) await msg.respond.send(chunk);
  }

  private async safeSend(msg: IncomingMessage, text: string, adapter: Pick<Adapter, "maxMessageLength">): Promise<void> {
    try {
      await this.sendChunks(msg, text, adapter);
    } catch (err) {
      this.log.warn(`${msg.platform}: could not send message:`, (err as Error).message);
    }
  }

  /** Tell a rate-limited user once per window instead of on every message. */
  private async noticeOnce(
    msg: IncomingMessage,
    noticeKey: string,
    waitMs: number,
    adapter: Pick<Adapter, "maxMessageLength">,
  ): Promise<void> {
    const last = this.limitNoticeAt.get(noticeKey) ?? 0;
    if (this.now() - last < Math.min(waitMs, 60_000)) return;
    this.limitNoticeAt.set(noticeKey, this.now());
    if (this.limitNoticeAt.size > 10_000) this.limitNoticeAt.clear();
    const secs = Math.ceil(waitMs / 1000);
    const when = secs > 120 ? `${Math.ceil(secs / 60)} minutes` : `${secs} seconds`;
    await this.safeSend(msg, `Slow down a little, ${msg.author.name}. You can ask again in ${when}.`, adapter);
  }

  private userFacingError(err: unknown): string {
    if (err instanceof BrainError) {
      switch (err.reason) {
        case "timeout":
          return "That took too long, so I gave up. Try a simpler question?";
        case "budget":
          return "That question needed more work than I'm allowed to spend on one reply.";
        case "max_turns":
          return "I went down a rabbit hole on that one and ran out of steps. Try narrowing it down?";
        case "auth":
          return "I can't reach my brain right now (the bot's Claude Code sign-in needs attention). The bot owner has been notified in the logs.";
        case "aborted":
          return "I was interrupted. Ask me again in a moment.";
      }
    }
    return "Something went wrong on my end. Try again in a moment.";
  }

  parseCommand(text: string): { name: string; arg: string } | null {
    const m = /^[/!]([a-z]+)(?:@\S+)?(?:\s+(.*))?$/is.exec(text.trim());
    if (!m) return null;
    const name = m[1]!.toLowerCase();
    if (!["help", "reset", "new", "forget", "mode", "fun", "ping", "stats"].includes(name)) return null;
    return { name, arg: (m[2] ?? "").trim() };
  }

  private async runCommand(
    name: string,
    arg: string,
    msg: IncomingMessage,
    key: string,
    adapter: Pick<Adapter, "maxMessageLength">,
  ): Promise<void> {
    const bot = this.config.botName;
    switch (name) {
      case "help":
        return this.safeSend(
          msg,
          [
            `I'm ${bot}, an open-source AI assistant powered by Claude. Mention me, reply to my messages or DM me.`,
            `Tip: reply to any message and mention me with "is this true?" to fact-check it.`,
            ``,
            `Commands:`,
            `/reset: forget this conversation`,
            `/mode fun | /mode default: switch personality`,
            `/ping: check that I'm alive`,
          ].join("\n"),
          adapter,
        );
      case "reset":
      case "new":
      case "forget":
        this.sessions.reset(key);
        return this.safeSend(msg, "Done. I've forgotten this conversation. Fresh start.", adapter);
      case "fun":
      case "mode": {
        const wanted = (name === "fun" ? "fun" : arg.toLowerCase()) as string;
        if (wanted !== "fun" && wanted !== "default" && wanted !== "regular" && wanted !== "normal") {
          const current = this.sessions.get(key).mode;
          return this.safeSend(msg, `Current mode: ${current}. Use "/mode fun" or "/mode default".`, adapter);
        }
        const mode: PersonaMode = wanted === "fun" ? "fun" : "default";
        this.sessions.setMode(key, mode);
        return this.safeSend(
          msg,
          mode === "fun" ? "Fun mode on. Buckle up." : "Back to default mode. Still witty, slightly less unhinged.",
          adapter,
        );
      }
      case "ping":
        return this.safeSend(msg, "Pong.", adapter);
      case "stats": {
        if (!this.isAdmin(msg)) return this.safeSend(msg, "Only bot admins can see stats.", adapter);
        const s = this.stats;
        const up = Math.round((this.now() - s.startedAt.getTime()) / 60000);
        return this.safeSend(
          msg,
          `Up ${up} min. Requests: ${s.received}, answered: ${s.answered}, failed: ${s.failed}, rate-limited: ${s.rateLimited}. ` +
            `Est. cost: $${s.costUsd.toFixed(2)}. Running: ${this.semaphore.running}, queued: ${this.semaphore.queued}. ` +
            `Conversations: ${this.sessions.size}.`,
          adapter,
        );
      }
    }
  }
}
