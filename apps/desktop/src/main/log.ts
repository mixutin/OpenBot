/** Tiny append-only file logs in app.getPath("logs"), rotated at 5 MB (one old copy kept). */
import fs from "node:fs";
import path from "node:path";
import { logsDir } from "./paths";

const MAX_BYTES = 5 * 1024 * 1024;

export class LogFile {
  private stream: fs.WriteStream | null = null;
  private bytes = 0;

  constructor(private readonly name: string) {}

  get file(): string {
    return path.join(logsDir(), this.name);
  }

  private open(): fs.WriteStream | null {
    if (this.stream) return this.stream;
    try {
      fs.mkdirSync(logsDir(), { recursive: true });
      try {
        this.bytes = fs.statSync(this.file).size;
      } catch {
        this.bytes = 0;
      }
      if (this.bytes > MAX_BYTES) this.rotate();
      this.stream = fs.createWriteStream(this.file, { flags: "a" });
      this.stream.on("error", () => {
        this.stream = null;
      });
    } catch {
      this.stream = null;
    }
    return this.stream;
  }

  private rotate(): void {
    try {
      this.stream?.end();
      this.stream = null;
      fs.renameSync(this.file, `${this.file}.1`);
    } catch {
      /* ignore */
    }
    this.bytes = 0;
  }

  write(text: string): void {
    const s = this.open();
    if (!s) return;
    s.write(text);
    this.bytes += Buffer.byteLength(text);
    if (this.bytes > MAX_BYTES) this.rotate();
  }

  line(level: string, ...parts: unknown[]): void {
    const msg = parts
      .map((p) => (p instanceof Error ? (p.stack ?? p.message) : typeof p === "string" ? p : safeJson(p)))
      .join(" ");
    this.write(`${new Date().toISOString()} ${level.toUpperCase()} ${msg}\n`);
  }

  close(): void {
    this.stream?.end();
    this.stream = null;
  }
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

const desktopLog = new LogFile("desktop.log");

export const log = {
  info: (...parts: unknown[]) => {
    console.log("[openbot]", ...parts);
    desktopLog.line("info", ...parts);
  },
  warn: (...parts: unknown[]) => {
    console.warn("[openbot]", ...parts);
    desktopLog.line("warn", ...parts);
  },
  error: (...parts: unknown[]) => {
    console.error("[openbot]", ...parts);
    desktopLog.line("error", ...parts);
  },
  close: () => desktopLog.close(),
};
