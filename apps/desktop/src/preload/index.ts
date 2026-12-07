/**
 * Preload for every OpenBot window (sandboxed, context-isolated).
 *
 * window.openbotDesktop is the small API the web app may use when it runs inside
 * the desktop app:
 *   platform, version, mode
 *   notify(title, body, options?)   native notification (mentions, DMs)
 *   setBadge(count)                 unread count on the Dock/taskbar
 *   checkForUpdates()               same as the menu item
 *   onNotificationClick(cb)         a notification was clicked: { tag, path }
 *
 * window.openbotShell is only exposed to the app's own bundled pages (chooser,
 * loading, error); the main process checks the sender again for every call.
 *
 * Sandboxed preloads can only require "electron" (and a few Node built-ins), so
 * this file must stay self-contained.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const found = process.argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : undefined;
}

const mode = arg("openbot-mode");

interface NotifyOptions {
  /** Your id for the notification (e.g. a message id); passed back on click. */
  tag?: string;
  /** Path in the web app to open on click, e.g. "/c/<channelId>"; passed back on click. */
  path?: string;
  silent?: boolean;
}

contextBridge.exposeInMainWorld("openbotDesktop", {
  platform: process.platform,
  version: arg("openbot-version") ?? "",
  mode: mode === "individual" || mode === "enterprise" ? mode : null,
  notify: (title: string, body: string, options?: NotifyOptions): Promise<boolean> =>
    ipcRenderer.invoke("openbot:notify", String(title ?? ""), String(body ?? ""), {
      tag: typeof options?.tag === "string" ? options.tag : undefined,
      path: typeof options?.path === "string" ? options.path : undefined,
      silent: options?.silent === true,
    }),
  setBadge: (count: number): Promise<boolean> => ipcRenderer.invoke("openbot:set-badge", Number(count) || 0),
  checkForUpdates: (): Promise<unknown> => ipcRenderer.invoke("openbot:check-updates"),
  onNotificationClick: (callback: (data: { tag: string | null; path: string | null }) => void): (() => void) => {
    const listener = (_e: IpcRendererEvent, data: { tag: string | null; path: string | null }) => callback(data);
    ipcRenderer.on("openbot:notification-click", listener);
    return () => ipcRenderer.removeListener("openbot:notification-click", listener);
  },
});

if (location.protocol === "file:") {
  contextBridge.exposeInMainWorld("openbotShell", {
    pageState: () => ipcRenderer.invoke("openbot:page-state"),
    chooseIndividual: () => ipcRenderer.invoke("openbot:choose-individual"),
    checkServer: (url: string) => ipcRenderer.invoke("openbot:check-server", String(url)),
    connectServer: (url: string) => ipcRenderer.invoke("openbot:connect-server", String(url)),
    retry: () => ipcRenderer.invoke("openbot:retry"),
    openLogs: () => ipcRenderer.invoke("openbot:open-logs"),
    showChooser: () => ipcRenderer.invoke("openbot:show-chooser"),
    closeChooser: () => ipcRenderer.invoke("openbot:close-chooser"),
    quit: () => ipcRenderer.invoke("openbot:quit"),
  });
}

// Lets the web app's CSS make room for the macOS traffic lights (hiddenInset title bar)
// and add a drag region: html[data-openbot-desktop="darwin"].
window.addEventListener("DOMContentLoaded", () => {
  document.documentElement.setAttribute("data-openbot-desktop", process.platform);
});
