/** Application menu and the optional tray icon (Windows/Linux). */
import { app, Menu, Tray, nativeImage, shell, dialog, type MenuItemConstructorOptions } from "electron";
import { dataDir, logsDir, paths } from "./paths";
import { getSettings } from "./settings";
import { checkForUpdatesManually, getUpdateState, restartToUpdate, setAllowPrerelease } from "./updater";

export interface MenuActions {
  showChooser(): void;
  showWindow(): void;
  setKeepInTray(value: boolean): void;
  quit(): void;
}

const REPO_URL = "https://github.com/mixutin/OpenBot";

function updateItems(): MenuItemConstructorOptions[] {
  const s = getUpdateState();
  if (s.state === "disabled") return [{ label: s.reason, enabled: false }];
  const items: MenuItemConstructorOptions[] = [];
  if (s.state === "ready") {
    items.push({ label: `Restart to update to ${s.version}`, click: () => void restartToUpdate() });
  } else if (s.state === "downloading") {
    items.push({ label: `Downloading update… ${s.percent}%`, enabled: false });
  } else {
    items.push({
      label: s.state === "checking" ? "Checking for updates…" : "Check for updates…",
      enabled: s.state !== "checking",
      click: () => void checkForUpdatesManually(),
    });
  }
  items.push({
    label: "Get pre-release builds",
    type: "checkbox",
    checked: getSettings().allowPrerelease,
    click: (item) => setAllowPrerelease(item.checked),
  });
  return items;
}

export function showAboutDialog(): void {
  const s = getUpdateState();
  const updates =
    s.state === "disabled"
      ? s.reason + "."
      : getSettings().allowPrerelease
        ? "Updates: automatic, including pre-releases."
        : "Updates: automatic.";
  void dialog.showMessageBox({
    type: "info",
    title: "About OpenBot",
    message: `OpenBot ${app.getVersion()}`,
    detail: [
      "A workspace where people and teams of AI agents work together.",
      "",
      updates,
      `Electron ${process.versions.electron} · Chromium ${process.versions.chrome} · Node ${process.versions.node}`,
      "",
      "MIT License. " + REPO_URL,
    ].join("\n"),
    buttons: ["OK"],
    icon: nativeImage.createFromPath(paths.icon(128)),
  });
}

export function buildMenu(actions: MenuActions): void {
  const mac = process.platform === "darwin";
  const settings = getSettings();
  const where: MenuItemConstructorOptions = { label: "Choose where OpenBot runs…", click: () => actions.showChooser() };
  const folders: MenuItemConstructorOptions[] = [
    { label: "Open data folder", enabled: settings.mode === "individual", click: () => void shell.openPath(dataDir()) },
    { label: "Open logs folder", click: () => void shell.openPath(logsDir()) },
  ];

  const template: MenuItemConstructorOptions[] = [];
  if (mac) {
    template.push({
      label: app.name,
      submenu: [
        { role: "about", label: "About OpenBot" },
        { type: "separator" },
        ...updateItems(),
        { type: "separator" },
        where,
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide", label: "Hide OpenBot" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit", label: "Quit OpenBot" },
      ],
    });
  }
  template.push({
    label: "File",
    submenu: [
      ...(mac ? [] : [where, { type: "separator" as const }]),
      ...folders,
      ...(mac
        ? [{ type: "separator" as const }, { role: "close" as const }]
        : [
            { type: "separator" as const },
            {
              label: "Keep running in the tray when closed",
              type: "checkbox" as const,
              checked: settings.keepInTray,
              click: (item: Electron.MenuItem) => actions.setKeepInTray(item.checked),
            },
            { type: "separator" as const },
            { label: "Quit OpenBot", accelerator: "CmdOrCtrl+Q", click: () => actions.quit() },
          ]),
    ],
  });
  template.push({ role: "editMenu" });
  template.push({
    label: "View",
    submenu: [
      { role: "reload" },
      { role: "forceReload" },
      { role: "toggleDevTools" },
      { type: "separator" },
      { role: "resetZoom" },
      { role: "zoomIn" },
      { role: "zoomOut" },
      { type: "separator" },
      { role: "togglefullscreen" },
    ],
  });
  template.push({ role: "windowMenu" });
  template.push({
    role: "help",
    submenu: [
      ...(mac ? [] : [{ label: "About OpenBot", click: showAboutDialog }, { type: "separator" as const }, ...updateItems()]),
      ...(mac ? [] : [{ type: "separator" as const }]),
      { label: "OpenBot on GitHub", click: () => void shell.openExternal(REPO_URL) },
      { label: "Report a problem", click: () => void shell.openExternal(`${REPO_URL}/issues/new`) },
    ],
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));

  if (mac) {
    const s = getUpdateState();
    app.setAboutPanelOptions({
      applicationName: "OpenBot",
      applicationVersion: app.getVersion(),
      version: s.state === "disabled" ? s.reason : "",
      copyright: "MIT License",
      website: REPO_URL,
    });
  }
}

let tray: Tray | null = null;

/** Tray icon with Show/Quit, only on Windows and Linux and only while "keep running in the tray" is on. */
export function syncTray(actions: MenuActions, unread = 0): void {
  const want = process.platform !== "darwin" && getSettings().keepInTray;
  if (!want) {
    tray?.destroy();
    tray = null;
    return;
  }
  if (!tray) {
    const icon = nativeImage.createFromPath(paths.icon(process.platform === "win32" ? 16 : 32));
    tray = new Tray(icon);
    tray.on("click", () => actions.showWindow());
  }
  tray.setToolTip(unread > 0 ? `OpenBot: ${unread} unread` : "OpenBot");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: "Show OpenBot", click: () => actions.showWindow() },
      { type: "separator" },
      { label: "Quit OpenBot", click: () => actions.quit() },
    ]),
  );
}

export function hasTray(): boolean {
  return tray !== null;
}
