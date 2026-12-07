import { CSRF_HEADER, CSRF_VALUE, type ApiErrorBody } from "@openbot/shared";

/** An error returned by the OpenBot API, or a network failure. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Minimal socket surface used by the realtime client (a WebSocket satisfies it). */
export interface SocketLike {
  onopen: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface Transport {
  request(method: string, path: string, body?: unknown): Promise<unknown>;
  openSocket(path: string): SocketLike;
}

function isErrorBody(x: unknown): x is ApiErrorBody {
  return typeof x === "object" && x !== null && "error" in x && typeof (x as ApiErrorBody).error?.message === "string";
}

export function wsUrl(path: string): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${path}`;
}

/** Talks to the real server: fetch for HTTP, WebSocket for realtime. */
export const httpTransport: Transport = {
  async request(method, path, body) {
    let res: Response;
    try {
      res = await fetch(path, {
        method,
        credentials: "same-origin",
        headers: {
          [CSRF_HEADER]: CSRF_VALUE,
          accept: "application/json",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new ApiError(0, "network", "Could not reach the OpenBot server. Check your connection and try again.");
    }
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!res.ok) {
      if (isErrorBody(data)) throw new ApiError(res.status, data.error.code, data.error.message);
      throw new ApiError(
        res.status,
        `http_${res.status}`,
        res.status >= 500
          ? `The server ran into a problem (${res.status}). Try again in a moment.`
          : `The request failed (${res.status}).`,
      );
    }
    return data;
  },
  openSocket(path) {
    return new WebSocket(wsUrl(path));
  },
};

let current: Transport = httpTransport;

export function setTransport(t: Transport): void {
  current = t;
}

export function transport(): Transport {
  return current;
}
