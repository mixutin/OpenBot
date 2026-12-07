/**
 * OpenBot desktop app (Electron main process).
 *
 * Individual mode: runs the OpenBot server in a utilityProcess on 127.0.0.1 and opens
 * it signed in with a per-launch token. Enterprise mode: opens the organization's
 * server URL. See apps/desktop/README.md.
 */
import path from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeImage,
  Notification,
  shell,
  type IpcMainInvokeEvent,
  type WebContents,
} from "electron";
import { LocalServer } from "./local-server";
import { log } from "./log";
import { buildMenu, hasTray, syncTray, type MenuActions } from "./menu";
import { dataDir, paths } from "./paths";
import { checkServer } from "./server-check";
import { getSettings, updateSettings, type DesktopMode } from "./settings";
import { checkForUpdatesManually, getUpdateState, initUpdater } from "./updater";
import {
  createChooserWindow,
  createMainWindow,
  getAllowedOrigin,
  isAppOrigin,
  isInternalPage,
  setAllowedOrigin,
} from "./window";

const PROTOCOL = "openbot";

// ------------------------------------------------------------------ state ---
let mainWindow: BrowserWindow | null = null;
let mainWindowMode: DesktopMode | null = null;
let chooserWindow: BrowserWindow | null = null;
let quitting = false;
/** True while windows are being swapped (mode change), so "all windows closed" doesn't quit. */
let switching = false;
let cleanedUp = false;
let unread = 0;
const pendingLinks: string[] = [];
let booted = false;
/** Path to open on the next successful load (e.g. /invite/<token> from a deep link). */
let pendingPath: string | null = null;

type PageState =
  | { kind: "loading"; message: string }
  | {
      kind: "error";
      title: string;
      message: string;
      details?: string;
      actions: ("retry" | "logs" | "chooser")[];
    };
let pageState: PageState = { kind: "loading", message: "Starting OpenBot…" };

const server = new LocalServer();
const notifications = new Set<Notification>();

// --------------------------------------------------------- single instance ---
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  main();
}

function main(): void {
  if (process.platform === "win32") app.setAppUserModelId("dev.openbot.desktop");
  app.setName("OpenBot");
  registerProtocol();

  app.on("second-instance", (_event, argv) => {
    const link = argv.find((a) => a.startsWith(`${PROTOCOL}:`));
    if (link) handleDeepLink(link);
    else showWindow();
  });
  // macOS delivers links through open-url, possibly before "ready".
  app.on("open-url", (event, url) => {
    event.preventDefault();
    handleDeepLink(url);
  });
  const firstLink = process.argv.find((a) => a.startsWith(`${PROTOCOL}:`));
  if (firstLink) pendingLinks.push(firstLink);

  server.on("ready", (info) => {
    if (getSettings().mode !== "individual") return;
    setAllowedOrigin(info.origin);
    const win = ensureMainWindow("individual");
    void win.loadURL(info.signInUrl).catch((err: Error) => log.warn("load failed:", err.message));
  });
  server.on("restarting", ({ delayMs }) => {
    if (getSettings().mode !== "individual") return;
    showLoading(delayMs > 2_000 ? "OpenBot stopped. Restarting…" : "Restarting OpenBot…");
  });
  server.on("failed", (info) => {
    if (getSettings().mode !== "individual") return;
    showError({
      title: info.message,
      message: "Try again, or open the logs folder to see what went wrong. Your data is safe.",
      details: info.details,
      actions: ["retry", "logs", "chooser"],
    });
  });

  app.on("window-all-closed", () => {
    // macOS apps stay open (and keep the local server running) until the user quits.
    if (switching) return;
    if (process.platform !== "darwin") app.quit();
  });
  app.on("activate", () => {
    if (!booted) return;
    if (BrowserWindow.getAllWindows().length === 0) boot();
    else showWindow();
  });
  app.on("before-quit", (event) => {
    quitting = true;
    if (cleanedUp) return;
    event.preventDefault();
    void cleanup().finally(() => app.quit());
  });

  void app.whenReady().then(() => {
    registerIpc();
    refreshMenus();
    initUpdater({ onChange: refreshMenus, beforeInstall: cleanup });
    booted = true;
    boot();
    for (const link of pendingLinks.splice(0)) handleDeepLink(link);
  });
}

async function cleanup(): Promise<void> {
  if (cleanedUp) return;
  quitting = true;
  try {
    await server.stop();
  } catch (err) {
    log.warn("stopping the local server failed:", err);
  }
  server.dispose();
  cleanedUp = true;
  log.close();
}

function registerProtocol(): void {
  if (process.defaultApp && process.argv.length >= 2) {
    // Development (`electron .`): register the electron binary plus the app path.
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1]!)]);
  } else {
    app.setAsDefaultProtocolClient(PROTOCOL);
  }
}

// ------------------------------------------------------------------- boot ---
function boot(): void {
  const s = getSettings();
  if (!s.mode) {
    showChooser();
    return;
  }
  if (s.mode === "individual") startIndividual();
  else startEnterprise(s.serverUrl!);
}

function ensureMainWindow(mode: DesktopMode): BrowserWindow {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindowMode === mode) return mainWindow;
  // Each mode has its own session partition, which is fixed when a window is created,
  // so a mode change replaces the window. Create the new one first so the app never
  // has zero windows in between.
  const old = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  const win = createMainWindow({ mode });
  mainWindow = win;
  mainWindowMode = mode;
  if (old) {
    switching = true;
    old.removeAllListeners("close");
    old.destroy();
    switching = false;
  }
  win.on("close", (event) => {
    if (!quitting && process.platform !== "darwin" && getSettings().keepInTray && hasTray()) {
      event.preventDefault();
      win.hide();
    }
  });
  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
      mainWindowMode = null;
    }
  });
  win.on("focus", () => win.flashFrame(false));
  win.webContents.on("did-fail-load", (_e, code, description, url, isMainFrame) => {
    if (!isMainFrame || code === -3 /* ERR_ABORTED: superseded by another navigation */) return;
    if (isInternalPage(url)) return;
    onLoadFailed(code, description, url);
  });
  win.webContents.on("did-finish-load", () => {
    const url = win.webContents.getURL();
    if (pendingPath && isAppOrigin(url)) {
      const target = new URL(pendingPath, getAllowedOrigin()!).toString();
      pendingPath = null;
      if (url !== target) void win.loadURL(target);
    }
  });
  win.webContents.on("render-process-gone", (_e, details) => {
    log.warn("renderer gone:", details.reason);
    if (details.reason !== "clean-exit" && !win.isDestroyed()) win.webContents.reload();
  });
  return win;
}

function startIndividual(): void {
  const win = ensureMainWindow("individual");
  const ready = server.ready;
  if (ready) {
    setAllowedOrigin(ready.origin);
    void win.loadURL(ready.signInUrl);
    return;
  }
  setAllowedOrigin(null);
  showLoading("Starting OpenBot…");
  server.start();
}

function startEnterprise(serverUrl: string): void {
  const origin = new URL(serverUrl).origin;
  setAllowedOrigin(origin);
  const win = ensureMainWindow("enterprise");
  const target = pendingPath ? new URL(pendingPath, origin).toString() : serverUrl;
  pendingPath = null;
  void win.loadURL(target).catch(() => {
    /* did-fail-load shows the error page */
  });
}

function onLoadFailed(code: number, description: string, url: string): void {
  const s = getSettings();
  if (s.mode === "enterprise") {
    let host = url;
    try {
      host = new URL(s.serverUrl ?? url).host;
    } catch {
      /* keep url */
    }
    showError({
      title: `Can't reach ${host}`,
      message: "Check your internet connection, or ask your administrator whether the server is running.",
      details: `${description} (${code})\n${url}`,
      actions: ["retry", "chooser"],
    });
  } else if (s.mode === "individual") {
    log.warn(`local page failed to load: ${description} (${code}) ${url}`);
    // While the server is (re)starting, LocalServer reports progress and failures itself.
    if (!server.ready) return;
    showError({
      title: "OpenBot isn't responding",
      message: "Try again to restart OpenBot's local server. Your data is safe.",
      details: `${description} (${code})\n${url}`,
      actions: ["retry", "logs", "chooser"],
    });
  }
}

function showLoading(message: string): void {
  pageState = { kind: "loading", message };
  const win = mainWindow ?? (getSettings().mode ? ensureMainWindow(getSettings().mode!) : null);
  if (!win) return;
  void win.loadFile(paths.page("loading"));
}

function showError(state: Omit<Extract<PageState, { kind: "error" }>, "kind">): void {
  pageState = { kind: "error", ...state };
  const mode = getSettings().mode;
  const win = mainWindow ?? (mode ? ensureMainWindow(mode) : null);
  if (!win) return;
  void win.loadFile(paths.page("error"));
  showWindow();
}

function retry(): void {
  const s = getSettings();
  if (s.mode === "individual") {
    showLoading("Starting OpenBot…");
    void server.restart();
  } else if (s.mode === "enterprise" && s.serverUrl) {
    startEnterprise(s.serverUrl);
  } else {
    showChooser();
  }
}

function showWindow(): void {
  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (!win) {
    if (chooserWindow && !chooserWindow.isDestroyed()) {
      chooserWindow.show();
      chooserWindow.focus();
    } else if (booted) {
      boot();
    }
    return;
  }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// ---------------------------------------------------------------- chooser ---
function showChooser(): void {
  if (chooserWindow && !chooserWindow.isDestroyed()) {
    chooserWindow.show();
    chooserWindow.focus();
    return;
  }
  const parent = mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() ? mainWindow : undefined;
  const win = createChooserWindow(parent);
  chooserWindow = win;
  win.on("closed", () => {
    if (chooserWindow === win) chooserWindow = null;
    // Closing the first-run chooser without choosing quits (except on macOS, where apps stay in the Dock).
    if (!getSettings().mode && !quitting && process.platform !== "darwin" && !mainWindow) app.quit();
  });
}

async function applyMode(mode: DesktopMode, serverUrl?: string, serverName?: string, path?: string): Promise<void> {
  const prev = getSettings();
  updateSettings(mode === "enterprise" ? { mode, serverUrl, serverName } : { mode });
  if (path) pendingPath = path;
  if (prev.mode === "individual" && mode !== "individual") {
    setAllowedOrigin(null);
    await server.stop();
  }
  switching = true;
  try {
    refreshMenus();
    boot();
    const chooser = chooserWindow;
    if (chooser && !chooser.isDestroyed()) chooser.close();
  } finally {
    switching = false;
  }
  showWindow();
}

// ------------------------------------------------------------- deep links ---
/**
 * openbot://invite?server=https://chat.example.com&token=abc  Join a workspace on that server.
 * openbot://open                                              Bring OpenBot to the front.
 */
function handleDeepLink(raw: string): void {
  if (!booted) {
    pendingLinks.push(raw);
    return;
  }
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return;
  }
  if (u.protocol !== `${PROTOCOL}:`) return;
  const action = (u.hostname || u.pathname.replace(/^\/+/, "").split("/")[0] || "").toLowerCase();
  if (action === "invite") {
    void handleInvite(u.searchParams.get("server"), u.searchParams.get("token"));
    return;
  }
  showWindow();
}

async function handleInvite(serverParam: string | null, token: string | null): Promise<void> {
  if (!token || !/^[A-Za-z0-9._~-]{8,512}$/.test(token)) {
    void dialog.showMessageBox({ type: "warning", message: "This invite link isn't complete.", detail: "Ask for a new invite link.", buttons: ["OK"] });
    return;
  }
  const s = getSettings();
  const serverInput = serverParam ?? (s.mode === "enterprise" ? s.serverUrl : undefined);
  if (!serverInput) {
    void dialog.showMessageBox({
      type: "warning",
      message: "This invite link doesn't say which server it's for.",
      detail: "Ask for a new invite link, or open the link in your browser.",
      buttons: ["OK"],
    });
    return;
  }
  const check = await checkServer(serverInput);
  if (!check.ok) {
    void dialog.showMessageBox({ type: "warning", message: "Couldn't open this invite.", detail: check.error, buttons: ["OK"] });
    return;
  }
  const invitePath = `/invite/${encodeURIComponent(token)}`;
  const sameServer = s.mode === "enterprise" && s.serverUrl === check.url;
  if (!sameServer) {
    const host = new URL(check.url).host;
    const { response } = await dialog.showMessageBox({
      type: "question",
      message: `Join ${check.workspaceName}?`,
      detail:
        `OpenBot will connect to ${host}.` +
        (s.mode === "individual"
          ? " Your workspace on this computer stays as it is. Switch back any time with File > Choose where OpenBot runs."
          : ""),
      buttons: ["Join", "Cancel"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response !== 0) return;
  }
  await applyMode("enterprise", check.url, check.workspaceName, invitePath);
}

// ------------------------------------------------------ badge & notifications ---
function setBadge(count: number): void {
  unread = Math.max(0, Math.min(99_999, Math.floor(Number.isFinite(count) ? count : 0)));
  if (process.platform === "win32") {
    const win = mainWindow;
    if (win && !win.isDestroyed()) {
      win.setOverlayIcon(
        unread > 0 ? nativeImage.createFromPath(path.join(paths.static, "icons", "badge-dot.png")) : null,
        unread > 0 ? `${unread} unread` : "",
      );
    }
  } else {
    app.setBadgeCount(unread);
  }
  syncTray(menuActions, unread);
}

function notify(title: string, body: string, options: { tag?: string; path?: string; silent?: boolean }): boolean {
  if (!Notification.isSupported()) return false;
  const n = new Notification({
    title: title.slice(0, 200) || "OpenBot",
    body: body.slice(0, 1_000),
    silent: options.silent === true,
    ...(process.platform === "darwin" ? {} : { icon: nativeImage.createFromPath(paths.icon(256)) }),
  });
  notifications.add(n);
  const forget = () => notifications.delete(n);
  n.on("close", forget);
  n.on("failed", forget);
  n.on("click", () => {
    forget();
    showWindow();
    mainWindow?.webContents.send("openbot:notification-click", { tag: options.tag ?? null, path: options.path ?? null });
  });
  n.show();
  if (process.platform !== "darwin" && mainWindow && !mainWindow.isFocused()) mainWindow.flashFrame(true);
  return true;
}

// -------------------------------------------------------------------- IPC ---
function senderUrl(event: IpcMainInvokeEvent): string {
  return event.senderFrame?.url ?? event.sender.getURL();
}

/** window.openbotDesktop: the web app (on the allowed origin) and our own pages. */
function fromApp(event: IpcMainInvokeEvent): boolean {
  const url = senderUrl(event);
  return isAppOrigin(url) || isInternalPage(url);
}

/** window.openbotShell: only our bundled pages (chooser, loading, error). */
function fromShell(event: IpcMainInvokeEvent): boolean {
  return isInternalPage(senderUrl(event));
}

function handle(channel: string, guard: (e: IpcMainInvokeEvent) => boolean, fn: (e: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void {
  ipcMain.handle(channel, (event, ...args) => {
    if (!guard(event)) {
      log.warn(`blocked IPC ${channel} from ${senderUrl(event)}`);
      throw new Error("Not allowed");
    }
    return fn(event, ...args);
  });
}

function registerIpc(): void {
  handle("openbot:notify", fromApp, (_e, title, body, options) => {
    const o = (options && typeof options === "object" ? options : {}) as Record<string, unknown>;
    return notify(String(title ?? ""), String(body ?? ""), {
      tag: typeof o.tag === "string" ? o.tag : undefined,
      path: typeof o.path === "string" && o.path.startsWith("/") ? o.path : undefined,
      silent: o.silent === true,
    });
  });
  handle("openbot:set-badge", fromApp, (_e, count) => {
    setBadge(Number(count));
    return true;
  });
  handle("openbot:check-updates", fromApp, async () => {
    const s = await checkForUpdatesManually();
    return s;
  });
  handle("openbot:update-state", fromApp, () => getUpdateState());

  handle("openbot:page-state", fromShell, () => ({
    ...pageState,
    mode: getSettings().mode ?? null,
    serverUrl: getSettings().serverUrl ?? null,
    hasMode: !!getSettings().mode,
    version: app.getVersion(),
    platform: process.platform,
  }));
  handle("openbot:choose-individual", fromShell, async () => {
    await applyMode("individual");
    return true;
  });
  handle("openbot:check-server", fromShell, (_e, url) => checkServer(String(url ?? "")));
  handle("openbot:connect-server", fromShell, async (_e, url) => {
    const result = await checkServer(String(url ?? ""));
    if (result.ok) await applyMode("enterprise", result.url, result.workspaceName);
    return result;
  });
  handle("openbot:retry", fromShell, () => {
    retry();
    return true;
  });
  handle("openbot:open-logs", fromShell, async () => {
    await shell.openPath(app.getPath("logs"));
    return true;
  });
  handle("openbot:open-data", fromShell, async () => {
    await shell.openPath(dataDir());
    return true;
  });
  handle("openbot:show-chooser", fromShell, () => {
    showChooser();
    return true;
  });
  handle("openbot:close-chooser", fromShell, (e) => {
    const win = BrowserWindow.fromWebContents(e.sender as WebContents);
    if (win && win === chooserWindow) win.close();
    return true;
  });
  handle("openbot:quit", fromShell, () => {
    app.quit();
    return true;
  });
}

// ------------------------------------------------------------------ menus ---
const menuActions: MenuActions = {
  showChooser,
  showWindow,
  setKeepInTray(value) {
    updateSettings({ keepInTray: value });
    refreshMenus();
  },
  quit: () => app.quit(),
};

function refreshMenus(): void {
  buildMenu(menuActions);
  syncTray(menuActions, unread);
}

