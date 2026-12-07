/** Small leveled logger that writes to stderr and hides secrets. */

export type LogLevel = "debug" | "info" | "warn" | "error" | "silent";

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const secrets = new Set<string>();

/** Register a value (token, key) that must never appear in logs. */
export function registerSecret(value: string | undefined | null): void {
  if (value && value.length >= 6) secrets.add(value);
}

export function redact(text: string): string {
  let out = text;
  for (const s of secrets) out = out.split(s).join("[redacted]");
  return out;
}

function format(arg: unknown): string {
  if (arg instanceof Error) return arg.stack ?? `${arg.name}: ${arg.message}`;
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

export class Logger {
  constructor(
    private level: LogLevel = "info",
    private readonly scope = "openbot",
    private readonly sink: (line: string) => void = (line) => process.stderr.write(line + "\n"),
  ) {}

  setLevel(level: LogLevel): void {
    this.level = level;
  }

  child(scope: string): Logger {
    const child = new Logger(this.level, `${this.scope}:${scope}`, this.sink);
    // Children follow later level changes of the parent.
    Object.defineProperty(child, "level", { get: () => this.level, set: (v: LogLevel) => (this.level = v) });
    return child;
  }

  private write(level: Exclude<LogLevel, "silent">, args: unknown[]): void {
    if (ORDER[level] < ORDER[this.level]) return;
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${this.scope}] ${args.map(format).join(" ")}`;
    this.sink(redact(line));
  }

  debug(...args: unknown[]): void {
    this.write("debug", args);
  }
  info(...args: unknown[]): void {
    this.write("info", args);
  }
  warn(...args: unknown[]): void {
    this.write("warn", args);
  }
  error(...args: unknown[]): void {
    this.write("error", args);
  }
}

export const log = new Logger((process.env.OPENBOT_LOG_LEVEL as LogLevel | undefined) ?? "info");
