/** Wires config, the Claude Code backend, memory and adapters into a running bot. */
import path from "node:path";
import { ADAPTER_NAMES, createAdapter, type AdapterName } from "./adapters/index.js";
import { Bot } from "./core/bot.js";
import { ClaudeCodeBrain, workDirFor } from "./core/claude.js";
import { enabledAdapters, type Config } from "./core/config.js";
import { log as rootLog, registerSecret, type Logger } from "./core/logger.js";
import { SessionStore } from "./core/sessions.js";
import type { Adapter, Brain } from "./core/types.js";

export interface CreateBotOptions {
  config: Config;
  log?: Logger;
  /** Use a different backend (tests). */
  brain?: Brain;
}

export function registerConfigSecrets(config: Config): void {
  const a = config.adapters;
  for (const s of [a.discord.token, a.telegram.token, a.slack.botToken, a.slack.appToken, process.env.ANTHROPIC_API_KEY]) {
    registerSecret(s);
  }
}

export function createBot({ config, log = rootLog, brain }: CreateBotOptions): Bot {
  registerConfigSecrets(config);
  const dataDir = config.dataDir!;
  const sessions = new SessionStore(
    path.join(dataDir, "sessions.json"),
    config.behavior.sessionIdleMinutes * 60_000,
    config.persona.defaultMode,
    log.child("sessions"),
  );
  const backend =
    brain ?? new ClaudeCodeBrain({ config: config.claude, workDir: workDirFor(dataDir), log: log.child("claude") });
  return new Bot({ config, brain: backend, sessions, log });
}

export interface StartOptions extends CreateBotOptions {
  /** Start only these adapters (default: every enabled one). */
  only?: string[];
}

/** Start the bot with its adapters. Resolves once every adapter is connected. */
export async function startBot(opts: StartOptions): Promise<{ bot: Bot; adapters: Adapter[] }> {
  const log = opts.log ?? rootLog;
  const names = (opts.only?.length ? opts.only : enabledAdapters(opts.config)) as string[];
  const unknown = names.filter((n) => !(ADAPTER_NAMES as readonly string[]).includes(n));
  if (unknown.length) throw new Error(`Unknown adapter(s): ${unknown.join(", ")}. Choose from ${ADAPTER_NAMES.join(", ")}.`);
  if (!names.length) {
    throw new Error(
      "No chat platform is configured. Set DISCORD_TOKEN, TELEGRAM_BOT_TOKEN or SLACK_BOT_TOKEN + SLACK_APP_TOKEN, " +
        'or run "openbot chat" to talk to the bot in this terminal.',
    );
  }
  const bot = createBot(opts);
  const adapters: Adapter[] = [];
  try {
    for (const name of names) {
      const adapter = await createAdapter(name as AdapterName, opts.config, log);
      await bot.addAdapter(adapter);
      adapters.push(adapter);
    }
  } catch (err) {
    await bot.stop();
    throw err;
  }
  return { bot, adapters };
}
