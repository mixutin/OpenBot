/**
 * Environment hygiene for Claude Code processes. Whatever environment the
 * SDK hands to the spawn function (by default the server's whole
 * process.env), credentials are removed and the launch's own variables win.
 */

/** Variables that hold credentials or point Claude Code at an API; never passed on. */
const SECRET_NAMES = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "NODE_OPTIONS",
  "ELECTRON_RUN_AS_NODE",
]);

/** Prefixes of server-side variables (config, data folder, launch token, ...). */
const SERVER_PREFIXES = ["OPENBOT_", "npm_"];

/** SDK/Claude Code variables that make sense inside a container (no host paths). */
const CONTAINER_ALLOWED = /^(CLAUDE_CODE_(ENTRYPOINT|ENABLE_SDK_FILE_CHECKPOINTING|DISABLE_\w+|MAX_OUTPUT_TOKENS|EFFORT_LEVEL)|CLAUDE_AGENT_SDK_\w+|CLAUDECODE|MCP_\w+|MAX_THINKING_TOKENS|MAX_MCP_OUTPUT_TOKENS|DISABLE_\w+|ENABLE_\w+|BASH_(DEFAULT|MAX)_\w+|BUN_ENABLE_CRASH_REPORTING|DEBUG|ANTHROPIC_(MODEL|SMALL_FAST_MODEL|DEFAULT_\w+_MODEL|BETAS))$/;

/** Claude Code and hosting variables of the server's own environment. */
const HOST_CLAUDE = /^(CLAUDE|CCR_)/;

type Env = Record<string, string | undefined>;

function isSecretValue(value: string, secretValues: Iterable<string | undefined>): boolean {
  for (const s of secretValues) if (s && s.length >= 8 && value.includes(s)) return true;
  return false;
}

/** The host environment minus credentials and server settings. */
export function scrubEnv(source: Env, secretValues: Iterable<string | undefined> = []): Record<string, string> {
  const secrets = [...secretValues];
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = name.toUpperCase();
    if (SECRET_NAMES.has(upper) || SERVER_PREFIXES.some((p) => name.startsWith(p))) continue;
    // A Claude Code session the server itself runs in (a terminal, CI, a hosted
    // environment) must not leak its session, auth or remote settings into agents.
    if (HOST_CLAUDE.test(upper) && !CONTAINER_ALLOWED.test(name)) continue;
    if (isSecretValue(value, secrets)) continue;
    out[name] = value;
  }
  return out;
}

/**
 * Environment for a Claude Code process on the host: the scrubbed host
 * environment (PATH, HOME, ... even when the runner passes only its own
 * variables), then the scrubbed SDK environment, then the launch's variables.
 */
export function localProcessEnv(
  spawnEnv: Env,
  launchEnv: Record<string, string>,
  secretValues: Iterable<string | undefined> = [],
  base: Env = process.env,
): Record<string, string> {
  const secrets = [...secretValues];
  return { ...scrubEnv(base, secrets), ...scrubEnv(spawnEnv, secrets), ...launchEnv };
}

/** Host variables a sandboxed agent gets: the basics a shell and toolchains need, no tokens. */
const SANDBOX_BASE = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_\w+|TERM|COLORTERM|TMPDIR|TZ|XDG_RUNTIME_DIR|SSL_CERT_FILE|SSL_CERT_DIR)$/;

/**
 * Environment for a sandboxed Claude Code process on the host: an allowlist of the
 * host environment (no GITHUB_TOKEN, AWS keys, ...), safe SDK variables, then the launch's.
 */
export function sandboxedProcessEnv(
  spawnEnv: Env,
  launchEnv: Record<string, string>,
  secretValues: Iterable<string | undefined> = [],
  base: Env = process.env,
): Record<string, string> {
  const secrets = [...secretValues];
  const pick = (source: Env, allowed: (name: string) => boolean) => {
    const out: Record<string, string> = {};
    for (const [name, value] of Object.entries(scrubEnv(source, secrets))) if (allowed(name)) out[name] = value;
    return out;
  };
  const basics = (name: string) => SANDBOX_BASE.test(name);
  return { ...pick(base, basics), ...pick(spawnEnv, (n) => basics(n) || CONTAINER_ALLOWED.test(n)), ...launchEnv };
}

/** Environment for a Claude Code process in a container: only safe SDK variables, then the launch's. */
export function containerProcessEnv(
  spawnEnv: Env,
  launchEnv: Record<string, string>,
  secretValues: Iterable<string | undefined> = [],
): Record<string, string> {
  const secrets = [...secretValues];
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(spawnEnv)) {
    if (value === undefined || !CONTAINER_ALLOWED.test(name) || SECRET_NAMES.has(name)) continue;
    if (isSecretValue(value, secrets)) continue;
    out[name] = value;
  }
  return { ...out, ...launchEnv };
}

/** Drop a leading script path the SDK adds when it thinks the executable is a JS file. */
export function claudeArgs(args: string[]): string[] {
  return args.length && /\.(c|m)?js$/.test(args[0]!) ? args.slice(1) : args;
}
