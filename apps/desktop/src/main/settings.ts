/**
 * Desktop settings: a small JSON file in app.getPath("userData").
 * Written atomically (temp file + rename) so a crash never leaves it half-written.
 */
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";

export type DesktopMode = "individual" | "enterprise";

export interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
  fullscreen?: boolean;
}

export interface DesktopSettings {
  /** Unset until the user picks one in the chooser. */
  mode?: DesktopMode;
  /** Enterprise server base URL, e.g. https://chat.example.com (no trailing slash). */
  serverUrl?: string;
  /** Workspace name the server reported when we connected (shown in menus). */
  serverName?: string;
  /** Receive pre-release builds from GitHub Releases (every commit is one). */
  allowPrerelease: boolean;
  /** Windows/Linux: keep running in the tray when the window is closed. */
  keepInTray: boolean;
  /** Last port the local server used. Reused when free so the web app's origin (and its local storage) stays the same. */
  localPort?: number;
  window?: WindowState;
}

const defaults = (): DesktopSettings => ({
  allowPrerelease: true,
  keepInTray: process.platform === "win32",
});

let cache: DesktopSettings | null = null;

export function settingsPath(): string {
  return path.join(app.getPath("userData"), "desktop-settings.json");
}

function sanitize(raw: unknown): DesktopSettings {
  const out = defaults();
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;
  if (r.mode === "individual" || r.mode === "enterprise") out.mode = r.mode;
  if (typeof r.serverUrl === "string" && r.serverUrl) out.serverUrl = r.serverUrl;
  if (typeof r.serverName === "string" && r.serverName) out.serverName = r.serverName;
  if (typeof r.allowPrerelease === "boolean") out.allowPrerelease = r.allowPrerelease;
  if (typeof r.keepInTray === "boolean") out.keepInTray = r.keepInTray;
  if (typeof r.localPort === "number" && Number.isInteger(r.localPort) && r.localPort > 1024 && r.localPort < 65536) {
    out.localPort = r.localPort;
  }
  const w = r.window as Record<string, unknown> | undefined;
  if (w && typeof w === "object" && typeof w.width === "number" && typeof w.height === "number") {
    out.window = {
      width: Math.round(w.width),
      height: Math.round(w.height),
      maximized: w.maximized === true,
      fullscreen: w.fullscreen === true,
      ...(typeof w.x === "number" && typeof w.y === "number" ? { x: Math.round(w.x), y: Math.round(w.y) } : {}),
    };
  }
  // An enterprise choice without a URL is not usable: ask again.
  if (out.mode === "enterprise" && !out.serverUrl) delete out.mode;
  return out;
}

export function getSettings(): DesktopSettings {
  if (cache) return cache;
  try {
    cache = sanitize(JSON.parse(fs.readFileSync(settingsPath(), "utf8")));
  } catch {
    cache = defaults();
  }
  return cache;
}

export function updateSettings(patch: Partial<DesktopSettings>): DesktopSettings {
  const next: DesktopSettings = { ...getSettings(), ...patch };
  for (const key of Object.keys(patch) as (keyof DesktopSettings)[]) {
    if (patch[key] === undefined) delete next[key];
  }
  cache = next;
  const file = settingsPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error("[settings] could not save:", err);
  }
  return next;
}
