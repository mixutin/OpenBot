/** BrowserWindow creation, saved size/position, and the navigation/permission locks. */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { app, BrowserWindow, screen, session, shell, type Rectangle, type Session } from "electron";
import { log } from "./log";
import { paths } from "./paths";
import { getSettings, updateSettings, type DesktopMode, type WindowState } from "./settings";

export const BACKGROUND = "#15181D";
const DEFAULT_SIZE = { width: 1280, height: 820 };
const MIN_SIZE = { width: 860, height: 560 };

/** Origin the main window may navigate within (local server or organization server). */
let allowedOrigin: string | null = null;

export function setAllowedOrigin(origin: string | null): void {
  allowedOrigin = origin;
}

export function getAllowedOrigin(): string | null {
  return allowedOrigin;
}

export function partitionFor(mode: DesktopMode): string {
  return mode === "individual" ? "persist:openbot-local" : "persist:openbot-org";
}

export function isAppOrigin(url: string): boolean {
  if (!allowedOrigin) return false;
  try {
    return new URL(url).origin === allowedOrigin;
  } catch {
    return false;
  }
}

export function isInternalPage(url: string): boolean {
  try {
    if (!url.startsWith("file:")) return false;
    const rel = path.relative(paths.static, fileURLToPath(url));
    return !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/** Open http(s) and mailto links in the default browser / mail app; ignore everything else. */
export function openExternal(url: string): void {
  try {
    const u = new URL(url);
    if (u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:") {
      void shell.openExternal(u.toString());
    } else {
      log.warn(`blocked opening ${u.protocol} link`);
    }
  } catch {
    /* not a URL */
  }
}

const preparedSessions = new WeakSet<Session>();

/** Permissions and user agent for a partition, once per session. */
function prepareSession(ses: Session): void {
  if (preparedSessions.has(ses)) return;
  preparedSessions.add(ses);
  const allowed = new Set([
    "notifications",
    "clipboard-sanitized-write",
    "clipboard-read",
    "media",
    "fullscreen",
    "pointerLock",
    "keyboardLock",
  ]);
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const origin = details.requestingUrl || wc.getURL();
    callback(allowed.has(permission) && isAppOrigin(origin));
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin) => {
    return allowed.has(permission) && isAppOrigin(requestingOrigin);
  });
  ses.setUserAgent(`${ses.getUserAgent()} OpenBotDesktop/${app.getVersion()}`);
}

function visibleBounds(state: WindowState | undefined): Partial<Rectangle> & { width: number; height: number } {
  const width = Math.max(state?.width ?? DEFAULT_SIZE.width, MIN_SIZE.width);
  const height = Math.max(state?.height ?? DEFAULT_SIZE.height, MIN_SIZE.height);
  if (state?.x === undefined || state.y === undefined) return { width, height };
  const rect = { x: state.x, y: state.y, width, height };
  const area = screen.getDisplayMatching(rect).workArea;
  const overlapX = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
  const overlapY = Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
  // Keep the saved position only if a good part of the title bar is on a screen.
  if (overlapX < 120 || overlapY < 80) return { width: Math.min(width, area.width), height: Math.min(height, area.height) };
  return rect;
}

function trackState(win: BrowserWindow): void {
  let timer: NodeJS.Timeout | undefined;
  const save = () => {
    if (win.isDestroyed()) return;
    const b = win.getNormalBounds();
    updateSettings({
      window: {
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
        maximized: win.isMaximized(),
        fullscreen: win.isFullScreen(),
      },
    });
  };
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(save, 500);
  };
  win.on("resize", later);
  win.on("move", later);
  win.on("maximize", save);
  win.on("unmaximize", save);
  win.on("enter-full-screen", save);
  win.on("leave-full-screen", save);
  win.on("close", () => {
    clearTimeout(timer);
    save();
  });
}

/** Lock navigation to the app origin; send everything else to the browser. */
function guardNavigation(win: BrowserWindow): void {
  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    if (isAppOrigin(url)) {
      // Same-origin pop-ups (for example an agent's desktop in its own window) stay in the app, locked down the same way.
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          backgroundColor: BACKGROUND,
          autoHideMenuBar: true,
          webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: paths.preload },
        },
      };
    }
    openExternal(url);
    return { action: "deny" };
  });
  wc.on("did-create-window", (child) => guardNavigation(child));
  wc.on("will-navigate", (event, url) => {
    if (isAppOrigin(url)) return;
    if (isInternalPage(url) && isInternalPage(wc.getURL())) return;
    event.preventDefault();
    openExternal(url);
  });
  wc.on("will-redirect", (event, url) => {
    if (isAppOrigin(url) || isInternalPage(url)) return;
    event.preventDefault();
    openExternal(url);
  });
  wc.on("will-attach-webview", (event) => event.preventDefault());
}

export interface MainWindowOptions {
  mode: DesktopMode;
}

export function createMainWindow({ mode }: MainWindowOptions): BrowserWindow {
  const state = getSettings().window;
  const bounds = visibleBounds(state);
  const partition = partitionFor(mode);
  prepareSession(session.fromPartition(partition));
  const mac = process.platform === "darwin";
  const win = new BrowserWindow({
    ...bounds,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    title: "OpenBot",
    backgroundColor: BACKGROUND,
    icon: mac ? undefined : paths.icon(512),
    autoHideMenuBar: false,
    ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 16, y: 18 } } : {}),
    webPreferences: {
      preload: paths.preload,
      partition,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: true,
      additionalArguments: [`--openbot-mode=${mode}`, `--openbot-version=${app.getVersion()}`],
    },
  });
  if (state?.maximized) win.maximize();
  if (state?.fullscreen && mac) win.setFullScreen(true);
  win.once("ready-to-show", () => win.show());
  trackState(win);
  guardNavigation(win);
  return win;
}

/** The small first-run window: "Use OpenBot on this computer" or "Connect to my organization's server". */
export function createChooserWindow(parent?: BrowserWindow): BrowserWindow {
  const mac = process.platform === "darwin";
  const win = new BrowserWindow({
    width: 560,
    height: 640,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    minimizable: true,
    show: false,
    center: true,
    title: "Welcome to OpenBot",
    backgroundColor: BACKGROUND,
    icon: mac ? undefined : paths.icon(256),
    autoHideMenuBar: true,
    ...(parent ? { parent, modal: !mac } : {}),
    ...(mac ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 14, y: 16 } } : {}),
    webPreferences: {
      preload: paths.preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      additionalArguments: [`--openbot-version=${app.getVersion()}`],
    },
  });
  if (!mac) win.setMenuBarVisibility(false);
  win.once("ready-to-show", () => win.show());
  guardNavigation(win);
  void win.loadFile(paths.page("chooser"));
  return win;
}
