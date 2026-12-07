/**
 * Auto-update from GitHub Releases (mixutin/OpenBot) with electron-updater.
 *
 * - Checks 10 s after start and every 6 hours; downloads in the background.
 * - "Get pre-release builds" (default on: every commit to main is a pre-release).
 * - When an update is downloaded: a non-blocking "Restart to update" prompt and menu item.
 * - Off when Nix manages the app, for deb/rpm/tarball installs on Linux (electron-updater
 *   only updates AppImages there), for the Windows portable build, in development, or
 *   when OPENBOT_DISABLE_UPDATES=1 (for IT-managed installs).
 */
import { app, dialog } from "electron";
import type { AppUpdater, UpdateInfo } from "electron-updater";
import { log } from "./log";
import { isNixManaged, linuxPackageType } from "./paths";
import { getSettings, updateSettings } from "./settings";

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const FIRST_CHECK_DELAY_MS = 10_000;

export type UpdateState =
  | { state: "disabled"; reason: string }
  | { state: "idle" }
  | { state: "checking" }
  | { state: "available"; version: string }
  | { state: "downloading"; version: string; percent: number }
  | { state: "ready"; version: string }
  | { state: "up-to-date" }
  | { state: "error"; message: string };

export interface UpdaterHooks {
  /** Rebuild menus when the state changes. */
  onChange(): void;
  /** Stop the local server and anything else before the app quits to install. */
  beforeInstall(): Promise<void>;
}

/** Why updates are off for this copy, or null when the updater may run. */
export function updatesDisabledReason(): string | null {
  if (process.env.OPENBOT_DISABLE_UPDATES === "1") return "Updates are turned off on this computer";
  if (isNixManaged()) return "Updates are managed by Nix";
  if (!app.isPackaged) return "Updates are off in development builds";
  if (process.platform === "linux") {
    const type = linuxPackageType();
    if (type === "deb" || type === "rpm" || type === "pacman") return "Updates are managed by your package manager";
    if (type !== "appimage") return "This copy doesn't update itself";
  }
  if (process.platform === "win32" && process.env.PORTABLE_EXECUTABLE_FILE) {
    return "The portable version doesn't update itself";
  }
  return null;
}

let updater: AppUpdater | null = null;
let state: UpdateState = { state: "idle" };
let hooks: UpdaterHooks | null = null;
let manualCheck = false;
let promptedFor: string | null = null;
let timer: NodeJS.Timeout | undefined;

export function getUpdateState(): UpdateState {
  return state;
}

function setState(next: UpdateState): void {
  state = next;
  hooks?.onChange();
}

export function initUpdater(h: UpdaterHooks): void {
  hooks = h;
  const reason = updatesDisabledReason();
  if (reason) {
    setState({ state: "disabled", reason });
    log.info(`updater: ${reason}`);
    return;
  }
  // Loaded lazily so development and Nix builds never touch it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { autoUpdater } = require("electron-updater") as typeof import("electron-updater");
  updater = autoUpdater;
  autoUpdater.logger = {
    info: (m?: unknown) => log.info("updater:", m),
    warn: (m?: unknown) => log.warn("updater:", m),
    error: (m?: unknown) => log.error("updater:", m),
    debug: () => {},
  };
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = getSettings().allowPrerelease;
  autoUpdater.allowDowngrade = false;

  autoUpdater.on("checking-for-update", () => setState({ state: "checking" }));
  autoUpdater.on("update-not-available", () => {
    setState({ state: "up-to-date" });
    if (manualCheck) {
      manualCheck = false;
      void dialog.showMessageBox({
        type: "info",
        message: "You're up to date",
        detail: `OpenBot ${app.getVersion()} is the newest version${getSettings().allowPrerelease ? ", including pre-releases" : ""}.`,
        buttons: ["OK"],
      });
    }
  });
  autoUpdater.on("update-available", (info: UpdateInfo) => setState({ state: "available", version: info.version }));
  autoUpdater.on("download-progress", (p) => {
    const version = "version" in state ? state.version : "";
    setState({ state: "downloading", version, percent: Math.round(p.percent) });
  });
  autoUpdater.on("update-downloaded", (info) => {
    manualCheck = false;
    setState({ state: "ready", version: info.version });
    promptRestart(info.version);
  });
  autoUpdater.on("error", (err: Error) => {
    log.warn("updater error:", err.message);
    setState({ state: "error", message: err.message });
    if (manualCheck) {
      manualCheck = false;
      void dialog.showMessageBox({
        type: "warning",
        message: "Couldn't check for updates",
        detail: err.message.split("\n")[0] ?? "",
        buttons: ["OK"],
      });
    }
  });

  setTimeout(() => void check(), FIRST_CHECK_DELAY_MS);
  timer = setInterval(() => void check(), CHECK_EVERY_MS);
}

async function check(): Promise<void> {
  if (!updater || state.state === "downloading" || state.state === "ready") return;
  try {
    await updater.checkForUpdates();
  } catch (err) {
    // Also reported through the "error" event.
    log.warn("update check failed:", (err as Error).message);
  }
}

/** Menu item / window.openbotDesktop.checkForUpdates(). Shows the result in a dialog. */
export async function checkForUpdatesManually(): Promise<UpdateState> {
  if (!updater) {
    void dialog.showMessageBox({
      type: "info",
      message: state.state === "disabled" ? state.reason : "Updates are not available",
      detail: `You're running OpenBot ${app.getVersion()}.`,
      buttons: ["OK"],
    });
    return state;
  }
  if (state.state === "ready") {
    promptRestart(state.version, true);
    return state;
  }
  manualCheck = true;
  await check();
  return state;
}

export function setAllowPrerelease(value: boolean): void {
  updateSettings({ allowPrerelease: value });
  if (updater) {
    updater.allowPrerelease = value;
    if (state.state !== "ready") void check();
  }
  hooks?.onChange();
}

/** Non-blocking: the dialog is not modal to any window and the app keeps working. */
function promptRestart(version: string, force = false): void {
  if (!force && promptedFor === version) return;
  promptedFor = version;
  void dialog
    .showMessageBox({
      type: "info",
      message: `OpenBot ${version} is ready`,
      detail: "Restart OpenBot to finish updating. Your agents pick up where they left off.",
      buttons: ["Restart to update", "Later"],
      defaultId: 0,
      cancelId: 1,
    })
    .then(({ response }) => {
      if (response === 0) void restartToUpdate();
    });
}

export async function restartToUpdate(): Promise<void> {
  if (!updater || state.state !== "ready") return;
  clearInterval(timer);
  try {
    await hooks?.beforeInstall();
  } finally {
    // isSilent=false shows the installer's progress on Windows; isForceRunAfter=true relaunches.
    updater.quitAndInstall(false, true);
  }
}
