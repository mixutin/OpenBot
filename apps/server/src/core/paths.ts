/** Per-OS default locations for OpenBot's config and data. */
import os from "node:os";
import path from "node:path";

const APP = "OpenBot";

export interface PathEnv {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

/**
 * Where OpenBot keeps session ids and Claude's empty working folder.
 * - Windows: %LOCALAPPDATA%\OpenBot
 * - macOS:   ~/Library/Application Support/OpenBot
 * - Linux:   $XDG_DATA_HOME/openbot or ~/.local/share/openbot
 * `OPENBOT_DATA_DIR` overrides all of them.
 */
export function defaultDataDir(opts: PathEnv = {}): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  if (env.OPENBOT_DATA_DIR) return env.OPENBOT_DATA_DIR;
  const p = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") {
    const base = env.LOCALAPPDATA ?? env.APPDATA ?? p.join(home, "AppData", "Local");
    return p.join(base, APP);
  }
  if (platform === "darwin") return p.join(home, "Library", "Application Support", APP);
  const xdg = env.XDG_DATA_HOME && p.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : p.join(home, ".local", "share");
  return p.join(xdg, APP.toLowerCase());
}

/**
 * Where a user-level config file may live.
 * - Windows: %APPDATA%\OpenBot\config.json
 * - macOS:   ~/Library/Application Support/OpenBot/config.json
 * - Linux:   $XDG_CONFIG_HOME/openbot/config.json or ~/.config/openbot/config.json
 */
export function defaultUserConfigPath(opts: PathEnv = {}): string {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const p = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") {
    const base = env.APPDATA ?? p.join(home, "AppData", "Roaming");
    return p.join(base, APP, "config.json");
  }
  if (platform === "darwin") return p.join(home, "Library", "Application Support", APP, "config.json");
  const xdg = env.XDG_CONFIG_HOME && p.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : p.join(home, ".config");
  return p.join(xdg, APP.toLowerCase(), "config.json");
}
