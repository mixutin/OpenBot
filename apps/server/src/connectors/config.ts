/**
 * Configuration: an optional JSON file plus environment variables.
 *
 * Everything has a default, so `DISCORD_TOKEN=... openbot start` works with no
 * file at all. Secrets (bot tokens) come from environment variables by
 * default; the file may also reference any variable as "env:NAME".
 */
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { defaultDataDir, defaultUserConfigPath } from "../lib/paths.js";

/** Tools the model may use. Only read-only web tools are allowed in chats. */
export const SAFE_TOOLS = ["WebSearch", "WebFetch"] as const;

const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);
const logLevel = z.enum(["debug", "info", "warn", "error", "silent"]);

/** "platform:userId" or "platform:*". */
const scopedId = z
  .string()
  .regex(/^[a-z0-9_-]+:.+$/i, 'use the form "platform:id", e.g. "discord:123456789"');

const secret = z.string().optional();

const adapterBase = { enabled: z.boolean().optional() };

export const configSchema = z
  .strictObject({
    /** Name the bot calls itself. Also used as a trigger word on platforms without real mentions. */
    botName: z.string().min(1).max(64).default("OpenBot"),
    logLevel: logLevel.default("info"),
    /** Folder for session ids and Claude's working folder. Defaults to a per-OS app-data folder. */
    dataDir: z.string().optional(),

    claude: z
      .strictObject({
        /** Claude model id. */
        model: z.string().min(1).default("claude-opus-5-5"),
        /** Optional model to use when the main one is overloaded. */
        fallbackModel: z.string().optional(),
        /** Reasoning effort. "low" or "medium" keeps chat replies fast and cheap. */
        effort: effort.default("medium"),
        /** Max agent turns (tool calls + answer) per reply. */
        maxTurns: z.number().int().min(1).max(50).default(10),
        /** Stop a reply that would cost more than this many USD. 0 = no limit. */
        maxBudgetUsdPerReply: z.number().min(0).default(0.5),
        /** Give up on a reply after this many seconds. */
        timeoutSeconds: z.number().int().min(10).max(3600).default(180),
        /** Tools the model may use. Only read-only web tools are supported. Use [] for no tools. */
        tools: z.array(z.enum(SAFE_TOOLS)).default([...SAFE_TOOLS]),
        /** Path to a Claude Code executable. Leave unset to use the one bundled with the SDK. */
        executablePath: z.string().optional(),
      })
      .prefault({}),

    persona: z
      .strictObject({
        /** Starting mode for new conversations: "default" or "fun". */
        defaultMode: z.enum(["default", "fun"]).default("default"),
        /** Extra instructions appended to the built-in system prompt. */
        extraInstructions: z.string().default(""),
        /** Replace the built-in system prompt entirely. */
        systemPrompt: z.string().optional(),
      })
      .prefault({}),

    behavior: z
      .strictObject({
        respondToDirectMessages: z.boolean().default(true),
        respondToMentions: z.boolean().default(true),
        respondToReplies: z.boolean().default(true),
        /** Extra words that trigger a reply when a message starts with them, e.g. ["hey openbot"]. */
        triggerWords: z.array(z.string().min(1)).default([]),
        /** Ignore messages from other bots (strongly recommended: avoids bot loops). */
        ignoreBots: z.boolean().default(true),
        /** How many earlier messages of the channel/thread to show the model, when the platform allows it. */
        historyMessages: z.number().int().min(0).max(50).default(10),
        /** "conversation": one memory per channel/thread. "user": one per person per channel. */
        sessionScope: z.enum(["conversation", "user"]).default("conversation"),
        /** Start a fresh memory after this many idle minutes. */
        sessionIdleMinutes: z.number().int().min(1).default(360),
        /** Longest answer to post, in characters, across all chunks. */
        maxReplyChars: z.number().int().min(200).max(40000).default(6000),
      })
      .prefault({}),

    limits: z
      .strictObject({
        perUserPerMinute: z.number().int().min(0).default(5),
        perUserPerDay: z.number().int().min(0).default(200),
        /** Claude Code processes allowed at once. */
        maxConcurrent: z.number().int().min(1).max(32).default(3),
        /** Requests that may wait for a free slot; more are turned away. */
        maxQueue: z.number().int().min(0).default(20),
      })
      .prefault({}),

    access: z
      .strictObject({
        /** If non-empty, only these users may talk to the bot ("discord:123"). */
        allowUsers: z.array(scopedId).default([]),
        blockUsers: z.array(scopedId).default([]),
        /** If non-empty, the bot only answers in these channels/chats ("telegram:-100123"). DMs are governed by allowUsers. */
        allowConversations: z.array(scopedId).default([]),
        /** If non-empty, the bot only answers in these servers/guilds/workspaces ("discord:987"). */
        allowServers: z.array(scopedId).default([]),
        /** Users who may run admin commands such as /stats. Rate limits do not apply to them. */
        admins: z.array(scopedId).default([]),
      })
      .prefault({}),

    adapters: z
      .strictObject({
        console: z.strictObject({ ...adapterBase }).prefault({}),
        discord: z.strictObject({ ...adapterBase, token: secret }).prefault({}),
        telegram: z.strictObject({ ...adapterBase, token: secret }).prefault({}),
        slack: z.strictObject({ ...adapterBase, botToken: secret, appToken: secret }).prefault({}),
      })
      .prefault({}),
  });

export type Config = z.infer<typeof configSchema>;
export type ConfigInput = z.input<typeof configSchema>;

export class ConfigError extends Error {
  override name = "ConfigError";
}

/** Replace "env:NAME" strings anywhere in the parsed JSON with process.env.NAME. */
export function resolveEnvRefs(value: unknown, env: NodeJS.ProcessEnv = process.env): unknown {
  if (typeof value === "string") {
    const m = /^env:([A-Za-z_][A-Za-z0-9_]*)$/.exec(value);
    if (m) return env[m[1]!];
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveEnvRefs(v, env));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = resolveEnvRefs(v, env);
    return out;
  }
  return value;
}

/** Fill adapter secrets from the standard environment variables when the file does not set them. */
function applyEnvDefaults(raw: Record<string, unknown>, env: NodeJS.ProcessEnv): Record<string, unknown> {
  const adapters = (raw.adapters ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const set = (adapter: string, key: string, envName: string) => {
    const a = (adapters[adapter] ??= {});
    if (a[key] === undefined && env[envName]) a[key] = env[envName];
  };
  set("discord", "token", "DISCORD_TOKEN");
  set("telegram", "token", "TELEGRAM_BOT_TOKEN");
  set("slack", "botToken", "SLACK_BOT_TOKEN");
  set("slack", "appToken", "SLACK_APP_TOKEN");
  const out: Record<string, unknown> = { ...raw, adapters };
  if (out.logLevel === undefined && env.OPENBOT_LOG_LEVEL) out.logLevel = env.OPENBOT_LOG_LEVEL;
  if (out.dataDir === undefined && env.OPENBOT_DATA_DIR) out.dataDir = env.OPENBOT_DATA_DIR;
  if (env.OPENBOT_MODEL) {
    const claude = ((out.claude as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
    claude.model ??= env.OPENBOT_MODEL;
    out.claude = claude;
  }
  return out;
}

function formatZodError(err: z.ZodError): string {
  return err.issues
    .map((i) => `  - ${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`)
    .join("\n");
}

/** Validate a raw config object (already JSON-parsed). */
export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
  if (raw !== undefined && (typeof raw !== "object" || raw === null || Array.isArray(raw))) {
    throw new ConfigError("The config file must contain a JSON object.");
  }
  const resolved = resolveEnvRefs(raw ?? {}, env) as Record<string, unknown>;
  // "$schema" is allowed for editor support but is not part of the config.
  delete resolved["$schema"];
  const withEnv = applyEnvDefaults(resolved, env);
  const result = configSchema.safeParse(withEnv);
  if (!result.success) throw new ConfigError(`Invalid configuration:\n${formatZodError(result.error)}`);
  const config = result.data;
  config.dataDir = path.resolve(config.dataDir ?? defaultDataDir({ env }));
  return config;
}

/** Strip // and /* *\/ comments so the config file may be commented (JSONC). */
export function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += c;
      if (c === "\\") {
        out += next ?? "";
        i++;
      } else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
    } else out += c;
  }
  return stripTrailingCommas(out);
}

/** Remove commas that directly precede } or ] (outside strings). */
function stripTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      out += c;
      if (c === "\\") {
        out += text[i + 1] ?? "";
        i++;
      } else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

/** Places a config file is looked for, in order. */
export function configCandidates(explicit?: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string[] {
  if (explicit) return [path.resolve(cwd, explicit)];
  if (env.OPENBOT_CONFIG) return [path.resolve(cwd, env.OPENBOT_CONFIG)];
  return [path.join(cwd, "openbot.config.json"), defaultUserConfigPath({ env })];
}

export interface LoadedConfig {
  config: Config;
  /** The file that was read, or undefined when running on defaults + env only. */
  path?: string;
}

/** Find, read and validate the config. An explicitly named file must exist. */
export function loadConfig(explicit?: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): LoadedConfig {
  const candidates = configCandidates(explicit, env, cwd);
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(stripJsonComments(fs.readFileSync(file, "utf8")));
    } catch (err) {
      throw new ConfigError(`Could not read ${file}: ${(err as Error).message}`);
    }
    try {
      return { config: parseConfig(raw, env), path: file };
    } catch (err) {
      if (err instanceof ConfigError) throw new ConfigError(`${file}\n${err.message}`);
      throw err;
    }
  }
  if (explicit || env.OPENBOT_CONFIG) throw new ConfigError(`Config file not found: ${candidates[0]}`);
  return { config: parseConfig(undefined, env) };
}

/** Which adapters should start: explicitly enabled, or not disabled and credentials present. */
export function enabledAdapters(config: Config): string[] {
  const a = config.adapters;
  const out: string[] = [];
  if (a.discord.enabled ?? Boolean(a.discord.token)) out.push("discord");
  if (a.telegram.enabled ?? Boolean(a.telegram.token)) out.push("telegram");
  if (a.slack.enabled ?? Boolean(a.slack.botToken && a.slack.appToken)) out.push("slack");
  if (a.console.enabled === true) out.push("console");
  return out;
}
