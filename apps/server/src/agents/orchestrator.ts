/**
 * The orchestrator decides which agents answer a message and keeps their
 * work orderly:
 *
 * - a DM with an agent: that agent answers;
 * - in channels and group chats: agents @-mentioned in the message;
 * - a thread reply without mentions: the agent the person is talking with in
 *   that thread (the last agent that replied, else the one that started it or
 *   was mentioned in it);
 * - an agent's reply that mentions other agents hands off to them, at most
 *   `agentHopLimit` hops per person message;
 * - one run per (agent, channel, thread) at a time; messages that arrive
 *   meanwhile are answered together by one follow-up run.
 */
import type { Message, MessageMetadata } from "@openbot/shared";
import type { ServerContext } from "../context.js";
import type { ChannelInfo, MessageRow } from "../chat/types.js";
import { parseJson } from "../db/index.js";
import type { BusEvents } from "../lib/bus.js";
import type { Runner } from "./runner.js";

/** Where a chain of agent replies started. */
export interface Chain {
  originMessageId: string;
  userId: string | null;
  /** Agent-to-agent hops so far (0 for the agent a person asked). */
  hops: number;
  /** A "hop limit reached" notice was posted for this chain. */
  noticed?: boolean;
}

export interface Job {
  agentId: string;
  channelId: string;
  threadRootId: string | null;
  triggerMessageId: string;
  chain: Chain;
  fromAgentId?: string;
}

interface Slot {
  /** The follow-up to run when the current run ends. */
  next: Job | null;
}

const slotKey = (j: Pick<Job, "agentId" | "channelId" | "threadRootId">) => `${j.agentId}|${j.channelId}|${j.threadRootId ?? ""}`;

function agentMentions(meta: MessageMetadata): string[] {
  return (meta.mentions ?? []).filter((m) => m.type === "agent").map((m) => m.id);
}

export class Orchestrator {
  private readonly slots = new Map<string, Slot>();
  private readonly idleWaiters: Array<() => void> = [];
  private closed = false;

  constructor(
    private readonly ctx: ServerContext,
    private readonly runner: Runner,
  ) {}

  attach(): void {
    this.ctx.bus.on("message.created", this.onMessage);
    this.ctx.bus.on("message.stop", this.onStop);
  }

  detach(): void {
    this.closed = true;
    this.ctx.bus.off("message.created", this.onMessage);
    this.ctx.bus.off("message.stop", this.onStop);
  }

  /** Resolves when no run is active or queued (tests, shutdown). */
  idle(): Promise<void> {
    if (this.slots.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private readonly onStop = ({ message }: BusEvents["message.stop"][0]): void => {
    if (!this.runner.stopMessage(message.id)) {
      // Nothing is writing it any more (e.g. the server restarted mid-reply).
      this.ctx.messages.updateMessage(message.id, { status: "stopped" });
    }
  };

  private readonly onMessage = ({ message, channel }: BusEvents["message.created"][0]): void => {
    if (this.closed || channel.archived || message.author.type !== "user") return;
    const chain: Chain = { originMessageId: message.id, userId: message.author.id, hops: 0 };
    for (const agentId of this.pickAgents(message, channel)) {
      this.enqueue({ agentId, channelId: channel.id, threadRootId: message.threadRootId, triggerMessageId: message.id, chain });
    }
  };

  /** Which agents should answer a person's message. */
  pickAgents(message: Message, channel: ChannelInfo): string[] {
    const agentMembers = new Set(channel.members.filter((m) => m.type === "agent").map((m) => m.id));
    if (agentMembers.size === 0) return [];
    if (channel.kind === "dm") return [...agentMembers];

    const mentioned = agentMentions(message.metadata).filter((id) => agentMembers.has(id));
    if (mentioned.length || !message.threadRootId) return mentioned;

    // A thread reply without mentions: the agent this person is talking with there.
    const rows = this.ctx.db.all<Pick<MessageRow, "id" | "author_type" | "author_id" | "metadata" | "thread_root_id">>(
      `SELECT id, author_type, author_id, metadata, thread_root_id FROM messages
       WHERE (id = ? OR thread_root_id = ?) AND id < ? AND deleted_at IS NULL ORDER BY id`,
      message.threadRootId,
      message.threadRootId,
      message.id,
    );
    const lastAgentReply = rows.filter((r) => r.thread_root_id && r.author_type === "agent" && agentMembers.has(r.author_id)).at(-1);
    if (lastAgentReply) return [lastAgentReply.author_id];
    const root = rows.find((r) => r.id === message.threadRootId);
    if (root?.author_type === "agent" && agentMembers.has(root.author_id)) return [root.author_id];
    const involved = new Set(rows.flatMap((r) => agentMentions(parseJson<MessageMetadata>(r.metadata, {}))).filter((id) => agentMembers.has(id)));
    return [...involved];
  }

  enqueue(job: Job): void {
    const key = slotKey(job);
    const slot = this.slots.get(key);
    if (slot) {
      // Busy: answer everything that arrived meanwhile in one follow-up run.
      slot.next = job;
      return;
    }
    const fresh: Slot = { next: null };
    this.slots.set(key, fresh);
    void this.drain(key, fresh, job);
  }

  private async drain(key: string, slot: Slot, first: Job): Promise<void> {
    let job: Job | null = first;
    while (job && !this.closed) {
      try {
        await this.run(job);
      } catch (err) {
        this.ctx.log.error("Agent run failed:", err);
      }
      job = slot.next;
      slot.next = null;
    }
    this.slots.delete(key);
    if (this.slots.size === 0) for (const resolve of this.idleWaiters.splice(0)) resolve();
  }

  /** Drop the queued follow-ups of an agent (it is being deleted or reset). */
  cancelAgent(agentId: string): void {
    for (const [key, slot] of this.slots) if (key.startsWith(`${agentId}|`) && slot.next?.agentId === agentId) slot.next = null;
  }

  private async run(job: Job): Promise<void> {
    const agent = this.ctx.agents.get(job.agentId);
    const channel = this.ctx.channels.getRow(job.channelId);
    if (!agent || !channel || channel.archived_at) return;
    if (!this.ctx.channels.isMember(channel.id, { type: "agent", id: agent.id })) return;
    // The person must still be allowed to use the agent: making it private cuts off
    // people who already had a DM or group with it.
    if (job.chain.userId && !this.ctx.agents.isVisibleTo(agent, job.chain.userId)) return;
    const triggered = new Set<string>([agent.id]);
    await this.runner.runWorkspace(agent, {
      channelId: channel.id,
      threadRootId: job.threadRootId,
      triggerMessageId: job.triggerMessageId,
      userId: job.chain.userId,
      handoff: job.fromAgentId ? { fromAgentId: job.fromAgentId, hops: job.chain.hops, limit: this.hopLimit() } : undefined,
      onAgentMessage: (message) => this.handOff(job, message, triggered),
    });
  }

  private hopLimit(): number {
    const n = this.ctx.settings.agentHopLimit();
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 4;
  }

  /** An agent's message mentions other agents: let them answer, within the hop limit. */
  private handOff(job: Job, message: Message, triggered: Set<string>): void {
    if (this.closed || message.author.type !== "agent") return;
    const members = new Set(this.ctx.channels.memberRows(job.channelId).filter((m) => m.member_type === "agent").map((m) => m.member_id));
    const targets = agentMentions(message.metadata).filter((id) => members.has(id) && !triggered.has(id));
    if (!targets.length) return;
    const hops = job.chain.hops + 1;
    if (hops > this.hopLimit()) {
      if (!job.chain.noticed) {
        job.chain.noticed = true;
        this.ctx.messages.createSystemMessage(
          job.channelId,
          `AI agents handed this request to each other ${this.hopLimit()} times, so OpenBot paused the hand-offs. Mention an agent to continue.`,
          job.threadRootId,
        );
      }
      return;
    }
    const chain: Chain = { ...job.chain, hops };
    for (const agentId of targets) {
      triggered.add(agentId);
      this.enqueue({ agentId, channelId: job.channelId, threadRootId: job.threadRootId, triggerMessageId: message.id, chain, fromAgentId: message.author.id });
    }
  }
}
