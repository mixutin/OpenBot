/**
 * Realtime hub: keeps every signed-in browser's WebSocket, fans events out
 * to people (by user, channel membership or everyone), relays typing and
 * tracks presence. Agents have no sockets; events about them go to people.
 */
import type { ClientEvent, MemberRef, ServerEvent, User } from "@openbot/shared";
import type { WebSocket } from "ws";
import type { Logger } from "../lib/logger.js";

/** What the hub needs to know about channels (implemented by ChannelService). */
export interface Membership {
  /** Ids of people who are members of the channel. */
  channelUserIds(channelId: string): string[];
  isMember(channelId: string, member: MemberRef): boolean;
}

const PING_INTERVAL_MS = 30_000;
const TYPING_THROTTLE_MS = 2_000;
/** Drop clients that stop reading: more than this many bytes queued. */
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const MAX_CLIENT_MESSAGE_BYTES = 4 * 1024;

interface Client {
  userId: string;
  /** The sign-in session the socket was opened with (closed when it ends). */
  sessionId: string | null;
  socket: WebSocket;
  alive: boolean;
}

export class RealtimeHub {
  private readonly clients = new Map<string, Set<Client>>();
  private readonly lastTyping = new Map<string, number>();
  private membership: Membership | null = null;
  private sessionActive: ((sessionId: string) => boolean) | null = null;
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly log: Logger) {
    this.timer = setInterval(() => this.heartbeat(), PING_INTERVAL_MS);
    this.timer.unref();
  }

  setMembership(membership: Membership): void {
    this.membership = membership;
  }

  /** How the heartbeat checks that a socket's session still exists and hasn't expired. */
  setSessionCheck(active: (sessionId: string) => boolean): void {
    this.sessionActive = active;
  }

  /** Register a signed-in socket. Sends "hello" and announces presence. */
  attach(user: User, socket: WebSocket, sessionId: string | null = null): void {
    const client: Client = { userId: user.id, sessionId, socket, alive: true };
    let set = this.clients.get(user.id);
    const firstSocket = !set || set.size === 0;
    if (!set) {
      set = new Set();
      this.clients.set(user.id, set);
    }
    set.add(client);

    socket.on("pong", () => {
      client.alive = true;
    });
    socket.on("message", (data, isBinary) => {
      client.alive = true;
      if (isBinary) return;
      const text = data.toString();
      if (text.length > MAX_CLIENT_MESSAGE_BYTES) return;
      this.onClientEvent(client, text);
    });
    socket.on("close", () => this.detach(client));
    socket.on("error", (err) => this.log.debug("WebSocket error:", err.message));

    this.send(client, { type: "hello", user: { ...user, online: true }, serverTime: new Date().toISOString() });
    if (firstSocket) this.broadcast({ type: "presence", userId: user.id, online: true });
  }

  private detach(client: Client): void {
    const set = this.clients.get(client.userId);
    if (!set?.delete(client)) return;
    if (set.size === 0) {
      this.clients.delete(client.userId);
      this.broadcast({ type: "presence", userId: client.userId, online: false });
    }
  }

  private onClientEvent(client: Client, text: string): void {
    let event: ClientEvent;
    try {
      event = JSON.parse(text) as ClientEvent;
    } catch {
      return;
    }
    if (event?.type === "typing" && typeof event.channelId === "string") {
      const member: MemberRef = { type: "user", id: client.userId };
      if (!this.membership?.isMember(event.channelId, member)) return;
      const key = `${client.userId}:${event.channelId}`;
      const now = Date.now();
      if (now - (this.lastTyping.get(key) ?? 0) < TYPING_THROTTLE_MS) return;
      this.lastTyping.set(key, now);
      if (this.lastTyping.size > 10_000) this.lastTyping.clear();
      this.toChannel(event.channelId, { type: "typing", channelId: event.channelId, member }, { exceptUserId: client.userId });
    }
    // "ping" only keeps the connection marked alive.
  }

  private send(client: Client, event: ServerEvent | string): void {
    const { socket } = client;
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.log.warn(`Dropping a slow realtime client for user ${client.userId}.`);
      socket.terminate();
      return;
    }
    socket.send(typeof event === "string" ? event : JSON.stringify(event));
  }

  private heartbeat(): void {
    for (const set of this.clients.values()) {
      for (const client of set) {
        if (!client.alive) {
          client.socket.terminate();
          continue;
        }
        // Signed out elsewhere, or the session expired.
        if (client.sessionId && this.sessionActive && !this.sessionActive(client.sessionId)) {
          client.socket.close(4001, "Signed out");
          continue;
        }
        client.alive = false;
        try {
          client.socket.ping();
        } catch {
          client.socket.terminate();
        }
      }
    }
  }

  isOnline(userId: string): boolean {
    return (this.clients.get(userId)?.size ?? 0) > 0;
  }

  onlineUserIds(): string[] {
    return [...this.clients.keys()];
  }

  toUser(userId: string, event: ServerEvent): void {
    const set = this.clients.get(userId);
    if (!set) return;
    const payload = JSON.stringify(event);
    for (const client of set) this.send(client, payload);
  }

  toUsers(userIds: Iterable<string>, event: ServerEvent): void {
    const payload = JSON.stringify(event);
    for (const id of new Set(userIds)) {
      const set = this.clients.get(id);
      if (set) for (const client of set) this.send(client, payload);
    }
  }

  /** Send to every person who is a member of the channel. */
  toChannel(channelId: string, event: ServerEvent, opts: { exceptUserId?: string } = {}): void {
    if (!this.membership) return;
    const ids = this.membership.channelUserIds(channelId).filter((id) => id !== opts.exceptUserId);
    this.toUsers(ids, event);
  }

  broadcast(event: ServerEvent): void {
    this.toUsers(this.clients.keys(), event);
  }

  /** Send each connected person their own version of an event (e.g. per-viewer fields). */
  broadcastEach(build: (userId: string) => ServerEvent | null): void {
    for (const userId of [...this.clients.keys()]) {
      const event = build(userId);
      if (event) this.toUser(userId, event);
    }
  }

  /** Close every socket of a person (signed out, disabled). */
  disconnectUser(userId: string, reason = "Signed out"): void {
    for (const client of this.clients.get(userId) ?? []) client.socket.close(4001, reason);
  }

  /** Close the sockets opened with one sign-in session (it signed out). */
  disconnectSession(sessionId: string, reason = "Signed out"): void {
    for (const set of this.clients.values()) for (const client of set) if (client.sessionId === sessionId) client.socket.close(4001, reason);
  }

  /** Close a person's sockets except those of one session (e.g. "sign out other devices"). */
  disconnectUserExcept(userId: string, keepSessionId: string | null, reason = "Signed out"): void {
    for (const client of this.clients.get(userId) ?? []) if (!keepSessionId || client.sessionId !== keepSessionId) client.socket.close(4001, reason);
  }

  close(): void {
    clearInterval(this.timer);
    for (const set of this.clients.values()) for (const c of set) c.socket.close(1001, "Server shutting down");
    this.clients.clear();
  }
}
