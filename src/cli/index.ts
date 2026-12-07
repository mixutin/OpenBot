#!/usr/bin/env node
/** `openbot` command line: start, chat, doctor, init. */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import { ConsoleAdapter } from "../adapters/console.js";
import { createBot, registerConfigSecrets, startBot } from "../app.js";
import { ClaudeCodeBrain, workDirFor } from "../core/claude.js";
import { ConfigError, enabledAdapters, loadConfig, type Config } from "../core/config.js";
import { log } from "../core/logger.js";

const HELP = `OpenBot: an open-source chat bot powered by Claude Code.

Usage:
  openbot start [--only discord,telegram,slack] [--config FILE]
                       Connect to every configured chat platform and answer messages.
  openbot chat [--config FILE]
                       Talk to the bot in this terminal (no chat platform needed).
  openbot doctor [--live] [--config FILE]
                       Check the setup. --live also sends one short test question to Claude.
  openbot init [--force]
                       Write openbot.config.json and .env.example in the current folder.

Options:
  -c, --config FILE    Config file (default: ./openbot.config.json, then the per-user config file).
      --env-file FILE  Load environment variables from FILE (default: ./.env if it exists).
  -v, --verbose        Debug logging.
  -h, --help           Show this help.
      --version        Show the version.

Tokens are read from environment variables: DISCORD_TOKEN, TELEGRAM_BOT_TOKEN,
SLACK_BOT_TOKEN and SLACK_APP_TOKEN. Claude Code uses ANTHROPIC_API_KEY, or the
account you signed in with by running \`claude\`.`;

function packageRoot(): string {
  // dist/cli/index.js or src/cli/index.ts -> package root
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function version(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot(), "package.json"), "utf8")) as { version: string };
    return pkg.version;
  } catch {
    return "unknown";
  }
}

function fail(message: string, code = 1): never {
  process.stderr.write(`openbot: ${message}\n`);
  process.exit(code);
}

function load(configPath: string | undefined, verbose: boolean): Config {
  try {
    const { config, path: file } = loadConfig(configPath);
    log.setLevel(verbose ? "debug" : config.logLevel);
    log.debug(file ? `Using config ${file}` : "No config file; using defaults and environment variables.");
    return config;
  } catch (err) {
    if (err instanceof ConfigError) fail(err.message);
    throw err;
  }
}

/** Stop cleanly on Ctrl+C (all platforms) and SIGTERM (Linux/macOS services). */
function onShutdown(stop: () => Promise<void>): void {
  let stopping = false;
  const handler = (signal: string) => {
    if (stopping) {
      process.stderr.write("\nForce quitting.\n");
      process.exit(130);
    }
    stopping = true;
    log.info(`${signal} received, shutting down…`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    stop()
      .catch((err: unknown) => log.error("Error while stopping:", err))
      .finally(() => process.exit(0));
  };
  process.on("SIGINT", () => handler("SIGINT"));
  process.on("SIGTERM", () => handler("SIGTERM"));
  if (process.platform === "win32") process.on("SIGBREAK", () => handler("SIGBREAK"));
}

async function cmdStart(config: Config, only: string[] | undefined): Promise<void> {
  const names = only?.length ? only : enabledAdapters(config);
  log.info(`Starting OpenBot ${version()} (${names.join(", ") || "no adapters"}) with model ${config.claude.model}`);
  log.info(`Data folder: ${config.dataDir}`);
  try {
    const { bot } = await startBot({ config, only });
    onShutdown(() => bot.stop());
    log.info("OpenBot is running. Press Ctrl+C to stop.");
  } catch (err) {
    fail((err as Error).message);
  }
}

async function cmdChat(config: Config): Promise<void> {
  // Keep the terminal readable: only warnings and errors unless --verbose.
  if (config.logLevel === "info") log.setLevel("warn");
  const bot = createBot({ config });
  const adapter = new ConsoleAdapter({
    botName: config.botName,
    onClose: () => {
      void bot.stop().finally(() => process.exit(0));
    },
  });
  onShutdown(() => bot.stop());
  await bot.addAdapter(adapter);
}

async function cmdDoctor(config: Config, configPath: string | undefined, live: boolean): Promise<void> {
  let problems = 0;
  const ok = (m: string) => process.stdout.write(`  ok    ${m}\n`);
  const warn = (m: string) => process.stdout.write(`  warn  ${m}\n`);
  const bad = (m: string) => {
    problems++;
    process.stdout.write(`  FAIL  ${m}\n`);
  };
  process.stdout.write(`OpenBot ${version()} on ${process.platform}-${process.arch}, Node ${process.versions.node}\n\n`);

  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 22) ok(`Node.js ${process.versions.node}`);
  else bad(`Node.js ${process.versions.node} is too old; install Node.js 22 or newer.`);

  const { path: file } = loadConfig(configPath);
  ok(file ? `Config: ${file}` : "Config: none (defaults + environment variables)");
  ok(`Model: ${config.claude.model}, effort ${config.claude.effort}, tools: ${config.claude.tools.join(", ") || "none"}`);

  try {
    fs.mkdirSync(config.dataDir!, { recursive: true });
    const probe = path.join(config.dataDir!, ".write-test");
    fs.writeFileSync(probe, "ok");
    fs.rmSync(probe);
    ok(`Data folder writable: ${config.dataDir}`);
  } catch (err) {
    bad(`Data folder not writable: ${config.dataDir} (${(err as Error).message})`);
  }

  const adapters = enabledAdapters(config);
  if (adapters.length) ok(`Chat platforms: ${adapters.join(", ")}`);
  else warn('No chat platform configured. Set a token (see README) or use "openbot chat".');
  const a = config.adapters;
  if (a.discord.enabled && !a.discord.token) bad("Discord is enabled but DISCORD_TOKEN is not set.");
  if (a.telegram.enabled && !a.telegram.token) bad("Telegram is enabled but TELEGRAM_BOT_TOKEN is not set.");
  if (a.slack.enabled && !(a.slack.botToken && a.slack.appToken)) bad("Slack is enabled but SLACK_BOT_TOKEN and SLACK_APP_TOKEN are not both set.");
  if (a.slack.botToken && !a.slack.botToken.startsWith("xoxb-")) warn("SLACK_BOT_TOKEN usually starts with xoxb-.");
  if (a.slack.appToken && !a.slack.appToken.startsWith("xapp-")) warn("SLACK_APP_TOKEN usually starts with xapp-.");

  if (process.env.ANTHROPIC_API_KEY) ok("ANTHROPIC_API_KEY is set (Claude Code will use it).");
  else warn("ANTHROPIC_API_KEY is not set; Claude Code will use the account you signed in with via `claude`.");

  if (live) {
    process.stdout.write("\n  Asking Claude a test question…\n");
    registerConfigSecrets(config);
    const brain = new ClaudeCodeBrain({
      config: { ...config.claude, tools: [], maxTurns: 1, timeoutSeconds: 120 },
      workDir: workDirFor(config.dataDir!),
      log: log.child("claude"),
    });
    try {
      const answer = await brain.ask({
        prompt: "Reply with exactly: OpenBot is ready.",
        systemPrompt: "You are a health check. Follow the instruction exactly.",
      });
      ok(`Claude Code answered: ${JSON.stringify(answer.text.slice(0, 80))}` + (answer.costUsd ? ` (~$${answer.costUsd.toFixed(4)})` : ""));
    } catch (err) {
      bad(`Claude Code test failed: ${(err as Error).message}`);
    }
  } else {
    process.stdout.write("\n  (Run `openbot doctor --live` to also test the connection to Claude.)\n");
  }

  process.stdout.write(problems ? `\n${problems} problem(s) found.\n` : "\nAll good.\n");
  process.exit(problems ? 1 : 0);
}

function cmdInit(force: boolean): void {
  const root = packageRoot();
  const files: [string, string][] = [
    ["openbot.config.example.json", "openbot.config.json"],
    [".env.example", ".env.example"],
  ];
  for (const [src, dest] of files) {
    const from = path.join(root, src);
    const to = path.join(process.cwd(), dest);
    if (fs.existsSync(to) && !force) {
      process.stdout.write(`skip  ${dest} (exists; use --force to overwrite)\n`);
      continue;
    }
    if (!fs.existsSync(from)) {
      process.stdout.write(`skip  ${dest} (template not found)\n`);
      continue;
    }
    fs.copyFileSync(from, to);
    process.stdout.write(`wrote ${dest}\n`);
  }
  process.stdout.write("\nNext: copy .env.example to .env, add your bot token(s), then run `openbot doctor`.\n");
}

async function main(argv: string[]): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string", short: "c" },
        "env-file": { type: "string" },
        only: { type: "string" },
        live: { type: "boolean" },
        force: { type: "boolean" },
        verbose: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean" },
      },
    });
  } catch (err) {
    fail(`${(err as Error).message}\n\n${HELP}`, 2);
  }
  const { values, positionals } = parsed;
  if (values.version) {
    process.stdout.write(`${version()}\n`);
    return;
  }
  const command = positionals[0] ?? (values.help ? "help" : undefined);
  if (!command || command === "help" || values.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }

  const envFile = values["env-file"] ?? (fs.existsSync(".env") ? ".env" : undefined);
  if (envFile) {
    const res = dotenv.config({ path: envFile, quiet: true });
    if (res.error && values["env-file"]) fail(`Could not read ${envFile}: ${res.error.message}`);
  }
  const verbose = Boolean(values.verbose);

  switch (command) {
    case "start": {
      const config = load(values.config, verbose);
      const only = values.only?.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
      return cmdStart(config, only);
    }
    case "chat":
      return cmdChat(load(values.config, verbose));
    case "doctor":
      return cmdDoctor(load(values.config, verbose), values.config, Boolean(values.live));
    case "init":
      return cmdInit(Boolean(values.force));
    default:
      fail(`Unknown command "${command}".\n\n${HELP}`, 2);
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  log.error(err);
  process.exit(1);
});
