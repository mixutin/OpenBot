#!/usr/bin/env node
/** `openbot` command line: start, doctor, create-owner, reset-password, invite. */
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import dotenv from "dotenv";
import { generatePassword, hashPassword, randomToken } from "../auth/crypto.js";
import { invitePath, inviteToDto } from "../auth/invites.js";
import { createContext, type ServerContext } from "../context.js";
import { startServer } from "../index.js";
import { ConfigError, loadServerConfig, type ServerConfig, type ServerConfigInput } from "../lib/config.js";
import { log } from "../lib/logger.js";
import { defaultUserConfigPath } from "../lib/paths.js";
import { VERSION } from "../lib/version.js";
import { joinDefaultChannels } from "../setup/seed.js";
import { openInBrowser } from "./open.js";

const HELP = `OpenBot: a workspace where people and teams of AI agents work together.

Usage:
  openbot start [--mode individual|enterprise] [--port N] [--host H] [--data-dir DIR]
                [--web-dir DIR] [--config FILE] [--open]
        Start the server. In individual mode it prints a sign-in link for this
        computer; --open opens it in your browser.
  openbot doctor [--config FILE]
        Check Node.js, the data folder, the mode, the Anthropic API key and Docker.
  openbot create-owner --email EMAIL --name NAME
        Create a workspace owner and print a one-time password (enterprise recovery).
  openbot reset-password --email EMAIL
        Set a new one-time password for an account and sign it out everywhere.
  openbot invite [--role member|admin] [--email EMAIL]
        Print an invite link (valid for 7 days, works once).

Options:
  -c, --config FILE    JSON config file (default: ./openbot.config.json, then the per-user config file).
      --data-dir DIR   Data folder (database, server secret). Also OPENBOT_DATA_DIR.
  -v, --verbose        Debug logging.
  -h, --help           Show this help.
      --version        Show the version.

Environment: OPENBOT_MODE, OPENBOT_PORT, OPENBOT_HOST, OPENBOT_PUBLIC_URL, OPENBOT_DATA_DIR,
OPENBOT_WEB_DIR, ANTHROPIC_API_KEY, ANTHROPIC_BASE_URL. A .env file in the current folder is loaded.`;

function fail(message: string, code = 1): never {
  process.stderr.write(`openbot: ${message}\n`);
  process.exit(code);
}

type Values = Record<string, string | boolean | undefined>;

function str(values: Values, key: string): string | undefined {
  const v = values[key];
  return typeof v === "string" ? v : undefined;
}

function findConfigFile(explicit: string | undefined): string | undefined {
  if (explicit) return path.resolve(explicit);
  const local = path.resolve("openbot.config.json");
  if (fs.existsSync(local)) return local;
  const user = defaultUserConfigPath();
  return fs.existsSync(user) ? user : undefined;
}

function overridesFrom(values: Values): ServerConfigInput {
  const o: ServerConfigInput = {};
  const mode = str(values, "mode");
  if (mode) o.mode = mode as ServerConfigInput["mode"];
  if (str(values, "port")) o.port = str(values, "port");
  if (str(values, "host")) o.host = str(values, "host");
  if (str(values, "data-dir")) o.dataDir = str(values, "data-dir");
  if (str(values, "web-dir")) o.webDir = str(values, "web-dir");
  if (values.verbose) o.logLevel = "debug";
  return o;
}

function loadConfig(values: Values): ServerConfig {
  try {
    return loadServerConfig({ file: findConfigFile(str(values, "config")), overrides: overridesFrom(values) });
  } catch (err) {
    if (err instanceof ConfigError) fail(err.message);
    throw err;
  }
}

/** Open the database without starting the HTTP server (works while the server runs). */
async function withContext<T>(values: Values, fn: (ctx: ServerContext) => Promise<T> | T): Promise<T> {
  const config = loadConfig(values);
  const ctx = createContext({ config, log });
  try {
    return await fn(ctx);
  } finally {
    ctx.hub.close();
    ctx.db.close();
  }
}

/** Stop cleanly on Ctrl+C (all platforms), SIGTERM (services) and SIGBREAK (Windows Ctrl+Break). */
function onShutdown(stop: () => Promise<void>): void {
  let stopping = false;
  const handler = (signal: string) => {
    if (stopping) {
      process.stderr.write("\nForce quitting.\n");
      process.exit(130);
    }
    stopping = true;
    log.info(`${signal} received, shutting down.`);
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

async function cmdStart(values: Values): Promise<void> {
  const configFile = findConfigFile(str(values, "config"));
  const overrides = overridesFrom(values);
  const preview = loadConfig(values);
  const launchToken = preview.mode === "individual" ? randomToken() : undefined;
  let server;
  try {
    server = await startServer({ configFile, config: overrides, launchToken });
  } catch (err) {
    if (err instanceof ConfigError) fail(err.message);
    const e = err as NodeJS.ErrnoException;
    if (e.code === "EADDRINUSE") fail(`Port ${preview.port} is already in use. Stop the other program or start with --port.`);
    if (e.code === "EACCES") fail(`Not allowed to listen on ${preview.host}:${preview.port}. Pick a port above 1024 with --port.`);
    throw err;
  }
  onShutdown(server.close);
  const { config } = server.context;
  const out = (line = "") => process.stdout.write(line + "\n");
  out(`OpenBot ${VERSION} is running in ${config.mode} mode at ${server.url}`);
  out(`Data folder: ${config.dataDir}`);
  if (!server.context.settings.anthropicApiKey()) {
    out("No Anthropic API key yet: set ANTHROPIC_API_KEY or add one in Settings so agents can answer.");
  }
  let openUrl = server.url;
  if (launchToken) {
    openUrl = `${server.url}/api/auth/local?token=${launchToken}`;
    out("");
    out("Open this link to sign in on this computer (valid until the server stops):");
    out(`  ${openUrl}`);
  } else if (server.context.users.count() === 0) {
    out("");
    out(`Open ${config.publicUrl ?? server.url} to create the owner account and set up the workspace.`);
  }
  if (values.open && !(await openInBrowser(openUrl))) out("Couldn't open a browser. Copy the link above instead.");
  out("");
  out("Press Ctrl+C to stop.");
}

async function cmdDoctor(values: Values): Promise<void> {
  let problems = 0;
  const ok = (m: string) => process.stdout.write(`  ok    ${m}\n`);
  const warn = (m: string) => process.stdout.write(`  warn  ${m}\n`);
  const bad = (m: string) => {
    problems++;
    process.stdout.write(`  FAIL  ${m}\n`);
  };
  process.stdout.write(`OpenBot ${VERSION} on ${process.platform}-${process.arch}\n\n`);

  const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
  if (major > 22 || (major === 22 && minor >= 13)) ok(`Node.js ${process.versions.node}`);
  else bad(`Node.js ${process.versions.node} is too old. Install Node.js 22.13 or newer.`);

  const config = loadConfig(values);
  ok(`Mode: ${config.mode}, listening on ${config.host}:${config.port}${config.publicUrl ? `, public URL ${config.publicUrl}` : ""}`);
  if (config.mode === "enterprise" && !config.publicUrl) warn("OPENBOT_PUBLIC_URL isn't set; invite links will use the address people open.");

  try {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const probe = path.join(config.dataDir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, "ok");
    fs.rmSync(probe);
    ok(`Data folder is writable: ${config.dataDir}`);
  } catch (err) {
    bad(`Can't write to the data folder ${config.dataDir}: ${(err as Error).message}`);
  }

  if (config.anthropicApiKey) ok("ANTHROPIC_API_KEY is set.");
  else warn("ANTHROPIC_API_KEY isn't set. You can also add the key in the app's Settings.");

  try {
    const { default: Docker } = await import("dockerode");
    const ping = new Docker().ping();
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("no answer within 3 seconds")), 3000).unref());
    await Promise.race([ping, timeout]);
    ok("Docker is reachable: agents can get their own containers with a desktop.");
  } catch (err) {
    warn(`Docker isn't reachable (${(err as Error).message}). Agents will use local folders instead of containers.`);
  }

  process.stdout.write(problems ? `\n${problems} problem(s) found.\n` : "\nAll good.\n");
  process.exit(problems ? 1 : 0);
}

async function cmdCreateOwner(values: Values): Promise<void> {
  const email = str(values, "email");
  const name = str(values, "name");
  if (!email || !name) fail('create-owner needs --email and --name, e.g. openbot create-owner --email ana@example.com --name "Ana".', 2);
  await withContext(values, async (ctx) => {
    if (ctx.users.getByEmail(email)) fail(`${email} already has an account. Use "openbot reset-password --email ${email}" instead.`);
    const password = generatePassword();
    const user = ctx.users.create({ email, name, passwordHash: await hashPassword(password), role: "owner" });
    joinDefaultChannels(ctx, user.id);
    process.stdout.write(`Created owner ${user.name} <${user.email}>.\nOne-time password: ${password}\nSign in and change it in your profile.\n`);
  });
}

async function cmdResetPassword(values: Values): Promise<void> {
  const email = str(values, "email");
  if (!email) fail("reset-password needs --email, e.g. openbot reset-password --email ana@example.com.", 2);
  await withContext(values, async (ctx) => {
    const user = ctx.users.getByEmail(email);
    if (!user) fail(`No account uses ${email}. Check the address, or create one with "openbot create-owner".`);
    const password = generatePassword();
    ctx.users.setPasswordHash(user.id, await hashPassword(password));
    ctx.sessions.deleteForUser(user.id);
    process.stdout.write(`New one-time password for ${user.email}: ${password}\nThe account was signed out everywhere. Sign in and change it in your profile.\n`);
  });
}

async function cmdInvite(values: Values): Promise<void> {
  const role = str(values, "role") ?? "member";
  if (role !== "member" && role !== "admin") fail('--role must be "member" or "admin".', 2);
  await withContext(values, (ctx) => {
    const owner = ctx.users.owner();
    if (!owner) fail('There is no owner yet. Start the server and finish setup, or run "openbot create-owner".');
    const { token, row } = ctx.invites.create({ email: str(values, "email"), role, createdBy: owner.id });
    const invite = inviteToDto(row, ctx.baseUrl() + invitePath(token));
    process.stdout.write(`Invite link (${role}, works once, expires ${invite.expiresAt}):\n  ${invite.url}\n`);
    if (!ctx.config.publicUrl) process.stdout.write("Set OPENBOT_PUBLIC_URL so links use your server's public address.\n");
  });
}

async function main(argv: string[]): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        config: { type: "string", short: "c" },
        mode: { type: "string" },
        port: { type: "string" },
        host: { type: "string" },
        "data-dir": { type: "string" },
        "web-dir": { type: "string" },
        open: { type: "boolean" },
        email: { type: "string" },
        name: { type: "string" },
        role: { type: "string" },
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
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const command = positionals[0];
  if (!command || command === "help" || values.help) {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  if (fs.existsSync(".env")) dotenv.config({ path: ".env", quiet: true });

  switch (command) {
    case "start":
      return cmdStart(values);
    case "doctor":
      return cmdDoctor(values);
    case "create-owner":
      return cmdCreateOwner(values);
    case "reset-password":
      return cmdResetPassword(values);
    case "invite":
      return cmdInvite(values);
    default:
      fail(`Unknown command "${command}". Run "openbot --help" to see the commands.`, 2);
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  log.error(err);
  process.exit(1);
});
