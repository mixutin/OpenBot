/**
 * Environment for the local server process.
 *
 * Apps started from the Dock/Finder (macOS) or some Linux launchers get a minimal
 * PATH (/usr/bin:/bin:...), so tools the server looks for, such as `claude`,
 * `docker` or `podman`, would not be found. We ask the user's login shell for its
 * PATH once (with a timeout), the way a terminal would see it, and add a few
 * well-known folders. Everything else in process.env is passed through unchanged
 * (OPENBOT_CLAUDE_PATH, ANTHROPIC_API_KEY, proxies, ...).
 */
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";

let cached: Promise<NodeJS.ProcessEnv> | null = null;

export function shellEnv(): Promise<NodeJS.ProcessEnv> {
  cached ??= build();
  return cached;
}

async function build(): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // Never leak Electron's own switches into the server or the tools it starts.
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  if (process.platform === "win32") return env;

  const sep = path.delimiter;
  const parts = (env.PATH ?? "").split(sep).filter(Boolean);
  const loginPath = await loginShellPath();
  if (loginPath) parts.unshift(...loginPath.split(sep).filter(Boolean));

  const home = os.homedir();
  const extra = [
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "local"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".nix-profile", "bin"),
    "/etc/profiles/per-user/" + os.userInfo().username + "/bin",
    "/run/current-system/sw/bin",
    "/nix/var/nix/profiles/default/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ];
  parts.push(...extra);
  env.PATH = [...new Set(parts)].join(sep);
  return env;
}

function loginShellPath(): Promise<string | undefined> {
  const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
  const marker = "__OPENBOT_PATH__";
  return new Promise((resolve) => {
    execFile(
      shell,
      ["-ilc", `printf '%s%s%s' '${marker}' "$PATH" '${marker}'`],
      { timeout: 4_000, env: { ...process.env, DISABLE_AUTO_UPDATE: "true" }, encoding: "utf8" },
      (err, stdout) => {
        if (err || typeof stdout !== "string") return resolve(undefined);
        const m = stdout.split(marker);
        resolve(m.length >= 3 && m[1] ? m[1] : undefined);
      },
    );
  });
}
