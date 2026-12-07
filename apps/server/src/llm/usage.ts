/**
 * Token usage metering for proxied Messages API responses: reads `usage`
 * from JSON bodies and from the message_start / message_delta events of a
 * server-sent event stream (incrementally, without holding the stream), and
 * adds it to usage_daily.
 */
import { StringDecoder } from "node:string_decoder";
import type { Db } from "../db/index.js";
import { estimateCostUsd, type TokenCounts } from "../lib/pricing.js";

export interface Usage extends TokenCounts {
  model: string;
}

interface ApiUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);

/** Collects usage from a response, whichever way it arrives. */
export class UsageCollector {
  model = "";
  private input = 0;
  private output = 0;
  private cacheRead = 0;
  private cacheWrite = 0;
  private seen = false;

  /**
   * Message usage fields are totals, and message_delta repeats them with the
   * latest values, so later values replace earlier ones.
   */
  apply(usage: ApiUsage | undefined | null, model?: unknown): void {
    if (typeof model === "string" && model) this.model = model;
    if (!usage || typeof usage !== "object") return;
    this.seen = true;
    this.input = num(usage.input_tokens) ?? this.input;
    this.output = num(usage.output_tokens) ?? this.output;
    this.cacheRead = num(usage.cache_read_input_tokens) ?? this.cacheRead;
    this.cacheWrite = num(usage.cache_creation_input_tokens) ?? this.cacheWrite;
  }

  /** A complete (non-streamed) Messages API JSON response. */
  applyJson(body: string): void {
    try {
      const msg = JSON.parse(body) as { type?: string; model?: unknown; usage?: ApiUsage };
      if (msg && msg.type === "message") this.apply(msg.usage, msg.model);
    } catch {
      /* not JSON: nothing to meter */
    }
  }

  /** One SSE event's data (JSON). */
  applyEvent(data: string): void {
    let ev: { type?: string; message?: { model?: unknown; usage?: ApiUsage }; usage?: ApiUsage };
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    if (ev?.type === "message_start") this.apply(ev.message?.usage, ev.message?.model);
    else if (ev?.type === "message_delta") this.apply(ev.usage);
  }

  result(fallbackModel = "unknown"): Usage | null {
    if (!this.seen) return null;
    return {
      model: this.model || fallbackModel,
      inputTokens: this.input,
      outputTokens: this.output,
      cacheReadTokens: this.cacheRead,
      cacheWriteTokens: this.cacheWrite,
    };
  }
}

/**
 * Incremental SSE reader: feed it raw chunks, it calls onData for each
 * complete event's data. Only the current partial line is kept in memory.
 */
export class SseReader {
  private readonly decoder = new StringDecoder("utf8");
  private line = "";
  private data: string[] = [];
  /** Lines longer than this are skipped (usage events are small). */
  private static readonly MAX_LINE = 1024 * 1024;
  private skipping = false;

  constructor(private readonly onData: (data: string) => void) {}

  push(chunk: Buffer | string): void {
    this.consume(typeof chunk === "string" ? chunk : this.decoder.write(chunk));
  }

  end(): void {
    this.consume(this.decoder.end() + "\n\n");
  }

  private consume(text: string): void {
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      if (text[i] !== "\n") continue;
      this.appendPart(text.slice(start, i));
      this.handleLine(this.line.endsWith("\r") ? this.line.slice(0, -1) : this.line);
      this.line = "";
      this.skipping = false;
      start = i + 1;
    }
    this.appendPart(text.slice(start));
  }

  private appendPart(part: string): void {
    if (this.skipping || !part) return;
    if (this.line.length + part.length > SseReader.MAX_LINE) {
      this.line = "";
      this.skipping = true;
      return;
    }
    this.line += part;
  }

  private handleLine(line: string): void {
    if (line === "") {
      if (this.data.length) this.onData(this.data.join("\n"));
      this.data = [];
      return;
    }
    if (line.startsWith("data:")) this.data.push(line.slice(line[5] === " " ? 6 : 5));
  }
}

const utcDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Add one request's usage to usage_daily. '' stands for "no person" / "no agent". */
export function recordUsage(db: Db, who: { agentId: string | null; userId: string | null }, usage: Usage, now = Date.now()): number {
  db.run(
    `INSERT INTO usage_daily (day, user_id, agent_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, requests)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)
     ON CONFLICT (day, user_id, agent_id, model) DO UPDATE SET
       input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
       cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
       requests = requests + 1`,
    utcDay(now),
    who.userId ?? "",
    who.agentId ?? "",
    usage.model,
    usage.inputTokens,
    usage.outputTokens,
    usage.cacheReadTokens,
    usage.cacheWriteTokens,
  );
  return estimateCostUsd(usage.model, usage);
}
