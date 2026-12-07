/**
 * The Anthropic API proxy Claude Code talks to (ANTHROPIC_BASE_URL=<server>/llm).
 *
 * - Authenticates the per-run token (Authorization: Bearer or x-api-key) and
 *   swaps it for the real API key, which never leaves the server.
 * - Forwards only the endpoints Claude Code needs; request and response bodies
 *   stream through unchanged (server-sent events included).
 * - Meters token usage per day, agent, person and model.
 * - Limits each run (and agent) to a few requests at a time, so one agent
 *   can't take every upstream connection, and refuses a run's requests once
 *   it has spent its budget (the admin's per-reply limit), whatever the agent
 *   does with its token.
 *
 * Written against plain Node request/response objects so it can serve both
 * the main Fastify app and the small listener agent containers use.
 */
import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import https from "node:https";
import { Transform, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Db } from "../db/index.js";
import type { Logger } from "../lib/logger.js";
import { tokenFromHeaders, type RunIdentity, type RunTokens } from "./tokens.js";
import { recordUsage, SseReader, UsageCollector, type Usage } from "./usage.js";

export const DEFAULT_UPSTREAM = "https://api.anthropic.com";
/** Requests bigger than this are refused (long conversations with images stay well below). */
export const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
/** JSON responses are buffered up to this size to read their usage. */
const MAX_METERED_JSON_BYTES = 8 * 1024 * 1024;
/** Requests one run, and one agent, may have open at once. */
export const MAX_IN_FLIGHT_PER_RUN = 8;
export const MAX_IN_FLIGHT_PER_AGENT = 16;
/** How long a run's spending is remembered (tokens live at most this long). */
const SPENT_TTL_MS = 24 * 60 * 60 * 1000;

/** Endpoints Claude Code uses with a custom base URL. Everything else is refused. */
const ALLOWED: { method: string; path: RegExp; metered: boolean }[] = [
  { method: "POST", path: /^\/v1\/messages$/, metered: true },
  { method: "POST", path: /^\/v1\/messages\/count_tokens$/, metered: false },
  { method: "GET", path: /^\/v1\/models(?:\/[\w.:@-]+)?$/, metered: false },
];

/** Headers that must not be forwarded in either direction. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);
/** Client headers replaced or dropped before forwarding. */
const STRIP_REQUEST = new Set(["authorization", "x-api-key", "cookie", "accept-encoding", "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip"]);

export interface LlmProxyOptions {
  db: Db;
  log: Logger;
  tokens: RunTokens;
  /** The real API key; read on every request so Settings changes apply immediately. */
  apiKey: () => string | undefined;
  /** Upstream base URL without a trailing slash. */
  upstream: () => string;
  /** Called after a metered request finished (or was cut off) with its usage. */
  onUsage?: (who: RunIdentity, usage: Usage, costUsd: number) => void;
  /** The most one run may spend (USD), or null for no limit. Read on every request. */
  runBudgetUsd?: () => number | null;
  maxInFlightPerRun?: number;
  maxInFlightPerAgent?: number;
}

function sendError(res: ServerResponse, status: number, type: string, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = JSON.stringify({ type: "error", error: { type, message } });
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

function forwardRequestHeaders(headers: IncomingHttpHeaders, apiKey: string): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || STRIP_REQUEST.has(name)) continue;
    out[name] = value;
  }
  out["x-api-key"] = apiKey;
  // Uncompressed responses, so usage can be read from the stream as it passes.
  out["accept-encoding"] = "identity";
  return out;
}

function forwardResponseHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name) || name === "set-cookie") continue;
    out[name] = value;
  }
  return out;
}

/** Passes chunks through unchanged while letting the meter look at them. */
class Tap extends Transform {
  constructor(private readonly observe: (chunk: Buffer) => void) {
    super();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    try {
      this.observe(chunk);
    } catch {
      /* metering must never break the stream */
    }
    done(null, chunk);
  }
}

/** Counts request bytes and fails the pipeline when the limit is passed. */
class Limit extends Transform {
  private bytes = 0;
  constructor(private readonly max: number) {
    super();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    this.bytes += chunk.length;
    if (this.bytes > this.max) done(Object.assign(new Error("Request body too large."), { code: "BODY_TOO_LARGE" }));
    else done(null, chunk);
  }
}

export class LlmProxy {
  private readonly httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });
  private readonly httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
  private readonly inFlightRuns = new Map<string, number>();
  private readonly inFlightAgents = new Map<string, number>();
  private readonly spent = new Map<string, { usd: number; at: number }>();

  constructor(private readonly opts: LlmProxyOptions) {}

  /** Estimated spending of a run so far (USD). */
  spentBy(runId: string): number {
    return this.spent.get(runId)?.usd ?? 0;
  }

  private addSpent(runId: string, usd: number): void {
    const now = Date.now();
    this.spent.set(runId, { usd: this.spentBy(runId) + usd, at: now });
    if (this.spent.size > 1000) for (const [id, e] of this.spent) if (now - e.at > SPENT_TTL_MS) this.spent.delete(id);
  }

  private static bump(map: Map<string, number>, key: string, delta: 1 | -1): void {
    const n = (map.get(key) ?? 0) + delta;
    if (n > 0) map.set(key, n);
    else map.delete(key);
  }

  /**
   * Handle one request. `path` is the part after the /llm prefix, including
   * any query string (e.g. "/v1/messages?beta=true").
   */
  async handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const who = this.opts.tokens.lookup(tokenFromHeaders(req.headers));
    if (!who) {
      req.resume();
      return sendError(res, 401, "authentication_error", "Unknown or expired OpenBot run token.");
    }
    const url = new URL(path, "http://proxy.invalid");
    const rule = ALLOWED.find((r) => r.method === req.method && r.path.test(url.pathname));
    if (!rule) {
      req.resume();
      return sendError(res, 404, "not_found_error", `OpenBot's API proxy doesn't forward ${req.method} ${url.pathname}.`);
    }
    const apiKey = this.opts.apiKey();
    if (!apiKey) {
      req.resume();
      return sendError(res, 401, "authentication_error", "No Anthropic API key is set. An admin can add one in OpenBot's Settings.");
    }
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > MAX_REQUEST_BYTES) {
      req.resume();
      return sendError(res, 413, "request_too_large", "The request is too large for OpenBot's API proxy.");
    }
    const budget = this.opts.runBudgetUsd?.() ?? null;
    if (rule.metered && budget !== null && budget > 0 && this.spentBy(who.runId) >= budget) {
      req.resume();
      return sendError(res, 403, "permission_error", "This reply reached its spending limit (set by a workspace admin), so OpenBot stopped forwarding requests.");
    }
    if (
      (this.inFlightRuns.get(who.runId) ?? 0) >= (this.opts.maxInFlightPerRun ?? MAX_IN_FLIGHT_PER_RUN) ||
      (this.inFlightAgents.get(who.agentId) ?? 0) >= (this.opts.maxInFlightPerAgent ?? MAX_IN_FLIGHT_PER_AGENT)
    ) {
      req.resume();
      return sendError(res, 429, "rate_limit_error", "Too many requests at once from this AI employee. Wait for the others to finish.");
    }
    LlmProxy.bump(this.inFlightRuns, who.runId, 1);
    LlmProxy.bump(this.inFlightAgents, who.agentId, 1);
    try {
      await this.forward(req, res, url, rule.metered, who, apiKey);
    } finally {
      LlmProxy.bump(this.inFlightRuns, who.runId, -1);
      LlmProxy.bump(this.inFlightAgents, who.agentId, -1);
    }
  }

  private async forward(req: IncomingMessage, res: ServerResponse, url: URL, metered: boolean, who: RunIdentity, apiKey: string): Promise<void> {

    const target = new URL(this.opts.upstream().replace(/\/+$/, "") + url.pathname + url.search);
    const client = target.protocol === "http:" ? http : https;
    const upstreamReq = client.request(target, {
      method: req.method,
      headers: forwardRequestHeaders(req.headers, apiKey),
      agent: target.protocol === "http:" ? this.httpAgent : this.httpsAgent,
    });

    const meter = metered ? new UsageCollector() : null;
    let recorded = false;
    const record = () => {
      if (recorded || !meter) return;
      recorded = true;
      const usage = meter.result();
      if (!usage) return;
      try {
        const cost = recordUsage(this.opts.db, who, usage);
        this.addSpent(who.runId, cost);
        this.opts.onUsage?.(who, usage, cost);
      } catch (err) {
        this.opts.log.error("Could not record token usage:", err);
      }
    };

    // The client went away: stop the upstream request too.
    res.on("close", () => {
      if (!res.writableFinished) upstreamReq.destroy();
    });

    const upstreamRes = new Promise<IncomingMessage>((resolve, reject) => {
      upstreamReq.once("response", resolve);
      upstreamReq.once("error", reject);
    });
    // Avoid an unhandled rejection if the body pipeline fails first.
    upstreamRes.catch(() => undefined);

    try {
      await pipeline(req, new Limit(MAX_REQUEST_BYTES), upstreamReq);
    } catch (err) {
      upstreamReq.destroy();
      if ((err as { code?: string }).code === "BODY_TOO_LARGE") {
        return sendError(res, 413, "request_too_large", "The request is too large for OpenBot's API proxy.");
      }
      if (res.destroyed) return;
      this.opts.log.warn(`LLM proxy: forwarding the request failed: ${(err as Error).message}`);
      return sendError(res, 502, "api_error", "OpenBot could not reach the Anthropic API.");
    }

    let upRes: IncomingMessage;
    try {
      upRes = await upstreamRes;
    } catch (err) {
      if (res.destroyed) return;
      this.opts.log.warn(`LLM proxy: the Anthropic API did not answer: ${(err as Error).message}`);
      return sendError(res, 502, "api_error", "OpenBot could not reach the Anthropic API.");
    }

    res.writeHead(upRes.statusCode ?? 502, forwardResponseHeaders(upRes.headers));
    res.flushHeaders();

    const contentType = String(upRes.headers["content-type"] ?? "");
    let observe: (chunk: Buffer) => void = () => undefined;
    let finish = () => undefined as void;
    if (meter && (upRes.statusCode ?? 0) < 400) {
      if (contentType.includes("text/event-stream")) {
        const sse = new SseReader((data) => meter.applyEvent(data));
        observe = (chunk) => sse.push(chunk);
        finish = () => sse.end();
      } else if (contentType.includes("json")) {
        const parts: Buffer[] = [];
        let size = 0;
        observe = (chunk) => {
          size += chunk.length;
          if (size <= MAX_METERED_JSON_BYTES) parts.push(chunk);
        };
        finish = () => {
          if (size <= MAX_METERED_JSON_BYTES) meter.applyJson(Buffer.concat(parts).toString("utf8"));
        };
      }
    }

    try {
      await pipeline(upRes, new Tap(observe), res);
    } catch (err) {
      // Client disconnects land here; usage seen so far is still recorded.
      if (!res.destroyed) this.opts.log.debug(`LLM proxy: response stream ended early: ${(err as Error).message}`);
    } finally {
      try {
        finish();
      } catch {
        /* ignore */
      }
      record();
    }
  }

  close(): void {
    this.httpsAgent.destroy();
    this.httpAgent.destroy();
  }
}
