/**
 * One running connector bot: receives messages from its adapter, passes them
 * through the access gate and the limits, asks the agent through the runner
 * and posts the reply, chunked to the platform's limits, with a typing
 * indicator while the agent works.
 */
import type { ConnectorConfig, ConnectorPlatform } from "@openbot/shared";
import type { AgentRunner } from "../agents/contracts.js";
import type { Logger } from "../lib/logger.js";
import { decide, PRIVATE_NOTICE } from "./access.js";
import { chunkMessage } from "./chunk.js";
import { KeyedMutex, QueueFullError, RateLimiter, Semaphore } from "./limits.js";
import { buildUserPrompt } from "./prompt.js";
import type { Adapter, ContextMessage, IncomingMessage } from "./types.js";

export interface BridgeLimits {
  /** Messages one person may send per minute / per day (0 = no limit). */
  perUserPerMinute: number;
  perUserPerDay: number;
  /** Replies this bot works on at once; more wait in a queue of maxQueue. */
  maxConcurrent: number;
  maxQueue: number;
  /** Earlier messages fetched as context, where the platform allows it. */
  historyMessages: number;
  /** Longest reply in characters; longer ones are cut with a note. */
  maxReplyChars: number;
  /** Tell a stranger at most once per this many ms that the bot is private. */
  privateNoticeMs: number;
  typingIntervalMs: number;
}

export const DEFAULT_LIMITS: BridgeLimits = {
  perUserPerMinute: 6,
  perUserPerDay: 300,
  maxConcurrent: 3,
  maxQueue: 20,
  historyMessages: 10,
  maxReplyChars: 12_000,
  privateNoticeMs: 6 * 3600_000,
  typingIntervalMs: 7000,
};

export interface BridgeDeps {
  agentId: string;
  platform: ConnectorPlatform;
  config: ConnectorConfig;
  adapter: Adapter;
  /** Read at message time: the agents module sets ctx.runner after connectors may have started. */
  getRunner(): AgentRunner | undefined;
  /** The agent still exists (not deleted). */
  agentExists(): boolean;
  log: Logger;
  limits?: Partial<BridgeLimits>;
  now?: () => number;
}

const MAX_TRACKED_THREADS = 5000;
const MAX_NOTICE_KEYS = 10_000;

/** Session key for the agent: platform + server + channel/chat + thread. */
export function conversationKey(msg: Pick<IncomingMessage, "platform" | "serverId" | "conversationId" | "threadId" | "isDirect">): string {
  return [msg.platform, msg.serverId ?? (msg.isDirect ? "dm" : "-"), msg.conversationId, msg.threadId ?? "-"].join(":");
}

function isAbort(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === "AbortError";
}

export class ConnectorBridge {
  private readonly deps: BridgeDeps;
  private readonly limits: BridgeLimits;
  private readonly limiter: RateLimiter;
  private readonly semaphore: Semaphore;
  private readonly mutex = new KeyedMutex();
  private readonly inFlight = new Set<AbortController>();
  private readonly noticeAt = new Map<string, number>();
  /** Threads (by conversation key) the bot has answered in. */
  private readonly botThreads = new Set<string>();
  private readonly now: () => number;
  private stopping = false;
  private handled = 0;

  constructor(deps: BridgeDeps) {
    this.deps = deps;
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
    this.now = deps.now ?? Date.now;
    this.limiter = new RateLimiter(
      [
        { limit: this.limits.perUserPerMinute, ms: 60_000 },
        { limit: this.limits.perUserPerDay, ms: 86_400_000 },
      ],
      this.now,
    );
    this.semaphore = new Semaphore(this.limits.maxConcurrent, this.limits.maxQueue);
  }

  get running(): number {
    return this.inFlight.size;
  }

  /** Connect the adapter and route its messages here. Rejects with the adapter's readable error. */
  async start(): Promise<void> {
    await this.deps.adapter.start((msg) => this.handle(msg));
  }

  /** Cancel replies in progress and disconnect. */
  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    for (const controller of this.inFlight) controller.abort();
    await this.deps.adapter.stop();
  }

  /** Entry point for every message the adapter receives. */
  async handle(msg: IncomingMessage): Promise<void> {
    if (this.stopping) return;
    if (++this.handled % 500 === 0) this.limiter.prune();
    const { config, log } = this.deps;
    const key = conversationKey(msg);
    const decision = decide(config, msg, { inBotThread: msg.threadId !== undefined && this.botThreads.has(key) });
    if (!decision.respond) {
      log.debug(`ignored message ${msg.id}: ${decision.reason}`);
      if (decision.notice === "private") await this.noticeOnce(msg, `private:${msg.author.id}`, this.limits.privateNoticeMs, PRIVATE_NOTICE);
      return;
    }

    try {
      const wait = this.limiter.take(msg.author.id);
      if (wait > 0) {
        const secs = Math.ceil(wait / 1000);
        const when = secs > 120 ? `${Math.ceil(secs / 60)} minutes` : `${secs} seconds`;
        await this.noticeOnce(msg, `limit:${msg.author.id}`, Math.min(wait, 60_000), `Slow down a little, ${msg.author.name}. You can ask again in ${when}.`);
        return;
      }
      await this.semaphore.run(() => this.mutex.run(key, () => this.answer(msg, decision.text, key)));
    } catch (err) {
      if (this.stopping || isAbort(err)) return;
      if (err instanceof QueueFullError) {
        await this.safeSend(msg, "I'm swamped right now. Try again in a minute.");
        return;
      }
      log.error(`Failed to answer message ${msg.id}:`, err);
      await this.safeSend(msg, "Something went wrong on my end. Try again in a moment.");
    }
  }

  private async answer(msg: IncomingMessage, text: string, key: string): Promise<void> {
    if (this.stopping) return;
    const { adapter, agentId, config, log } = this.deps;
    if (!this.deps.agentExists()) return;
    const runner = this.deps.getRunner();
    if (!runner) {
      await this.safeSend(msg, "I'm not available right now. Try again later.");
      return;
    }

    const controller = new AbortController();
    this.inFlight.add(controller);
    const stopTyping = this.startTyping(msg);
    try {
      let history: ContextMessage[] = [];
      if (this.limits.historyMessages > 0 && msg.respond.fetchHistory) {
        try {
          history = await msg.respond.fetchHistory(this.limits.historyMessages);
        } catch (err) {
          log.debug("Could not fetch history:", (err as Error).message);
        }
      }
      // With an allowlist, people outside it can't steer the agent through
      // history or the message being replied to either.
      const allowed = config.allowedUserIds?.length ? new Set(config.allowedUserIds) : null;
      const trusted = (m: ContextMessage) => !allowed || m.fromBot === true || allowed.has(m.author.id);
      history = history.filter(trusted);
      const replyTo = msg.replyTo && trusted(msg.replyTo) ? msg.replyTo : undefined;
      const prompt = buildUserPrompt({ ...msg, text, replyTo }, { history, now: new Date(this.now()) });
      const result = await runner.runExternal({
        agentId,
        conversationKey: key,
        author: { platform: msg.platform, id: msg.author.id, name: msg.author.name },
        prompt,
        formatting: adapter.formatting,
        model: config.model || undefined,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (msg.threadId !== undefined) this.trackThread(key);
      stopTyping();
      const reply = result.text.trim() || "(I came up empty on that one. Try rephrasing?)";
      for (const chunk of chunkMessage(reply, { maxLength: adapter.maxMessageLength, maxTotal: this.limits.maxReplyChars })) {
        if (controller.signal.aborted) return;
        await msg.respond.send(chunk);
      }
    } finally {
      stopTyping();
      this.inFlight.delete(controller);
      await msg.respond.done?.().catch(() => undefined);
    }
  }

  private trackThread(key: string): void {
    this.botThreads.delete(key);
    this.botThreads.add(key);
    if (this.botThreads.size > MAX_TRACKED_THREADS) {
      const oldest = this.botThreads.values().next().value;
      if (oldest !== undefined) this.botThreads.delete(oldest);
    }
  }

  private startTyping(msg: IncomingMessage): () => void {
    const typing = msg.respond.typing?.bind(msg.respond);
    if (!typing) return () => {};
    let stopped = false;
    const tick = () => {
      if (!stopped) typing().catch(() => undefined);
    };
    tick();
    const timer = setInterval(tick, this.limits.typingIntervalMs);
    timer.unref?.();
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }

  private async safeSend(msg: IncomingMessage, text: string): Promise<void> {
    try {
      for (const chunk of chunkMessage(text, { maxLength: this.deps.adapter.maxMessageLength })) await msg.respond.send(chunk);
    } catch (err) {
      this.deps.log.warn("Could not send a message:", (err as Error).message);
    }
  }

  /** Send a notice at most once per `windowMs` per key. */
  private async noticeOnce(msg: IncomingMessage, key: string, windowMs: number, text: string): Promise<void> {
    const last = this.noticeAt.get(key);
    if (last !== undefined && this.now() - last < windowMs) return;
    if (this.noticeAt.size >= MAX_NOTICE_KEYS) this.noticeAt.clear();
    this.noticeAt.set(key, this.now());
    await this.safeSend(msg, text);
  }
}
