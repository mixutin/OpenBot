/**
 * Server configuration: defaults < optional JSON config file < environment
 * variables < explicit overrides (CLI flags, desktop app).
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Mode } from "@openbot/shared";
import type { LogLevel } from "./logger.js";
import { defaultDataDir } from "./paths.js";

export const DEFAULT_PORT = 7420;

const logLevels = ["debug", "info", "warn", "error", "silent"] as const;

/** Everything is optional here; resolveConfig fills mode-dependent defaults. */
export const serverConfigSchema = z.object({
  mode: z.enum(["individual", "enterprise"], { error: 'mode must be "individual" or "enterprise".' }).optional(),
  host: z.string().min(1).optional(),
  port: z.coerce
    .number({ error: "port must be a number." })
    .int()
    .min(0, "port must be between 0 and 65535.")
    .max(65535, "port must be between 0 and 65535.")
    .optional(),
  publicUrl: z
    .url({ protocol: /^https?$/, error: "publicUrl must be a full http:// or https:// URL." })
    .transform((u) => u.replace(/\/+$/, ""))
    .optional(),
  dataDir: z.string().min(1).optional(),
  webDir: z.string().min(1).optional(),
  trustProxy: z
    .union([z.boolean(), z.array(z.string().min(1)), z.string().min(1)], {
      error: 'trustProxy must be true, false, "auto" or a list of proxy addresses (IPs or CIDRs).',
    })
    .transform((v): TrustProxy => {
      if (typeof v !== "string") return v;
      const t = v.trim().toLowerCase();
      if (t === "true" || t === "false") return t === "true";
      if (t === "auto") return "auto";
      return v.split(",").map((a) => a.trim()).filter(Boolean);
    })
    .optional(),
  logLevel: z.enum(logLevels).optional(),
  anthropicApiKey: z.string().optional(),
  anthropicBaseUrl: z.string().optional(),
});

/**
 * Which peers may set X-Forwarded-For: all (true), none (false), a list of proxy
 * addresses, or "auto" (enterprise default: loopback and private addresses that
 * aren't agent containers, see http/proxy-trust.ts).
 */
export type TrustProxy = boolean | string[] | "auto";

export type ServerConfigInput = z.input<typeof serverConfigSchema>;

export interface ServerConfig {
  mode: Mode;
  host: string;
  port: number;
  /** Public base URL without a trailing slash, e.g. https://chat.example.com. Used in invite links. */
  publicUrl?: string;
  dataDir: string;
  /** Folder with the built web app (index.html). */
  webDir?: string;
  trustProxy: TrustProxy;
  logLevel: LogLevel;
  anthropicApiKey?: string;
  anthropicBaseUrl?: string;
  /** The parsed config file, for extensions that read their own keys. */
  raw: Record<string, unknown>;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

export interface LoadConfigOptions {
  /** JSON config file. Missing file is an error only when given explicitly. */
  file?: string;
  env?: NodeJS.ProcessEnv;
  overrides?: ServerConfigInput;
}

function readFile(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new ConfigError(`Could not read the config file ${file}: ${(err as Error).message}`);
  }
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a JSON object");
    return value as Record<string, unknown>;
  } catch (err) {
    throw new ConfigError(`The config file ${file} is not valid JSON: ${(err as Error).message}`);
  }
}

function fromEnv(env: NodeJS.ProcessEnv): ServerConfigInput {
  const out: ServerConfigInput = {};
  const set = <K extends keyof ServerConfigInput>(key: K, value: string | undefined) => {
    if (value !== undefined && value !== "") out[key] = value as ServerConfigInput[K];
  };
  set("mode", env.OPENBOT_MODE);
  set("port", env.OPENBOT_PORT);
  set("host", env.OPENBOT_HOST);
  set("publicUrl", env.OPENBOT_PUBLIC_URL);
  set("dataDir", env.OPENBOT_DATA_DIR);
  set("webDir", env.OPENBOT_WEB_DIR);
  set("logLevel", env.OPENBOT_LOG_LEVEL);
  set("trustProxy", env.OPENBOT_TRUST_PROXY);
  set("anthropicApiKey", env.ANTHROPIC_API_KEY);
  set("anthropicBaseUrl", env.ANTHROPIC_BASE_URL);
  return out;
}

function definedOnly<T extends object>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function parse(input: unknown, source: string): z.output<typeof serverConfigSchema> {
  const res = serverConfigSchema.safeParse(input);
  if (!res.success) {
    const issue = res.error.issues[0]!;
    const where = issue.path.length ? `${issue.path.join(".")}: ` : "";
    throw new ConfigError(`Invalid setting in ${source}: ${where}${issue.message}`);
  }
  return res.data;
}

export function loadServerConfig(opts: LoadConfigOptions = {}): ServerConfig {
  const env = opts.env ?? process.env;
  const raw = opts.file ? readFile(opts.file) : {};
  const merged = {
    ...parse(raw, opts.file ?? "config file"),
    ...definedOnly(parse(fromEnv(env), "environment variables")),
    ...definedOnly(parse(opts.overrides ?? {}, "options")),
  };
  const mode: Mode = merged.mode ?? "individual";
  const enterprise = mode === "enterprise";
  return {
    mode,
    host: merged.host ?? (enterprise ? "0.0.0.0" : "127.0.0.1"),
    port: merged.port ?? DEFAULT_PORT,
    publicUrl: merged.publicUrl,
    dataDir: path.resolve(merged.dataDir ?? defaultDataDir({ env })),
    webDir: merged.webDir ? path.resolve(merged.webDir) : undefined,
    // Never "trust everyone" by default: agent containers reach the server directly.
    trustProxy: merged.trustProxy ?? (enterprise ? "auto" : false),
    logLevel: merged.logLevel ?? "info",
    anthropicApiKey: merged.anthropicApiKey || undefined,
    anthropicBaseUrl: merged.anthropicBaseUrl || undefined,
    raw,
  };
}
