import type { ClientEvent, ServerEvent } from "@openbot/shared";
import { transport, type SocketLike } from "./transport";

export type RealtimeState = { state: "connecting" | "open" } | { state: "closed"; retryAt: number };

interface Handlers {
  onEvent(ev: ServerEvent): void;
  onState(s: RealtimeState): void;
  /** Called after a reconnect (not the first connect) so the app can re-sync. */
  onResync(): void;
}

const MIN_DELAY = 1000;
const MAX_DELAY = 30_000;

/** One WebSocket to /api/ws with exponential reconnect and keepalive pings. */
export class Realtime {
  private socket: SocketLike | null = null;
  private attempts = 0;
  private everOpened = false;
  private stopped = true;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly handlers: Handlers) {}

  start(): void {
    this.stopped = false;
    this.connect();
    window.addEventListener("online", this.retryNow);
  }

  stop(): void {
    this.stopped = true;
    window.removeEventListener("online", this.retryNow);
    this.clearTimers();
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.onclose = null;
      s.close(1000, "client stopped");
    }
  }

  send(ev: ClientEvent): void {
    if (this.socket && this.socket.readyState === 1) this.socket.send(JSON.stringify(ev));
  }

  /** Skip the wait and reconnect now. */
  retryNow = (): void => {
    if (this.stopped || (this.socket && this.socket.readyState <= 1)) return;
    this.clearTimers();
    this.connect();
  };

  private clearTimers(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.retryTimer = null;
    this.pingTimer = null;
  }

  private connect(): void {
    this.handlers.onState({ state: "connecting" });
    let socket: SocketLike;
    try {
      socket = transport().openSocket("/api/ws");
    } catch {
      this.scheduleRetry();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      const reconnect = this.everOpened;
      this.everOpened = true;
      this.attempts = 0;
      this.handlers.onState({ state: "open" });
      this.pingTimer = setInterval(() => this.send({ type: "ping" }), 25_000);
      if (reconnect) this.handlers.onResync();
    };
    socket.onmessage = (e: MessageEvent) => {
      if (typeof e.data !== "string") return;
      let ev: ServerEvent;
      try {
        ev = JSON.parse(e.data) as ServerEvent;
      } catch {
        return;
      }
      if (ev && typeof ev.type === "string") this.handlers.onEvent(ev);
    };
    socket.onerror = () => {
      /* onclose follows */
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (!this.stopped) this.scheduleRetry();
    };
  }

  private scheduleRetry(): void {
    const base = Math.min(MAX_DELAY, MIN_DELAY * 2 ** this.attempts);
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.attempts++;
    this.handlers.onState({ state: "closed", retryAt: Date.now() + delay });
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }
}
