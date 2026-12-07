# OpenBot desktop app

The desktop app for Windows, macOS and Linux (including NixOS). It either runs OpenBot
privately on your computer or connects to the OpenBot server your organization runs.

## Install

Download the file for your computer from the
[GitHub Releases page](https://github.com/mixutin/OpenBot/releases). Every commit to `main`
produces a pre-release; tagged versions are regular releases.

| System | File | Notes |
| --- | --- | --- |
| Windows 10/11 (x64) | `OpenBot-<version>-win-x64-setup.exe` | Installs for your user only; you can pick the folder. |
| Windows, no install | `OpenBot-<version>-win-x64-portable.exe` | Runs from anywhere. Does not update itself. |
| macOS, Apple silicon | `OpenBot-<version>-mac-arm64.dmg` | Drag OpenBot to Applications. |
| macOS, Intel | `OpenBot-<version>-mac-x64.dmg` | |
| Linux (x64/arm64) | `OpenBot-<version>-linux-<arch>.AppImage` | `chmod +x` and run. Updates itself. |
| Debian, Ubuntu | `OpenBot-<version>-linux-<arch>.deb` | `sudo apt install ./OpenBot-*.deb` |
| Other Linux | `OpenBot-<version>-linux-<arch>.tar.gz` | Unpack and run `openbot`. |
| NixOS / Nix | the OpenBot flake | See [NixOS](#nixos) below. |

Builds are not code-signed yet:

- **Windows** may show "Windows protected your PC". Choose **More info**, then **Run anyway**.
- **macOS** may say the app can't be opened. Open **System Settings > Privacy & Security** and
  choose **Open Anyway**, or right-click OpenBot in Applications and choose **Open**.
- **Ubuntu 24.04 and later** restrict the sandbox that AppImages use. If the AppImage does not
  start, install the `.deb` instead, or start it with `--no-sandbox`.

Claude Code itself is not inside the installer (it is about 430 MB). OpenBot uses, in this order:
the path in `OPENBOT_CLAUDE_PATH`, a copy it downloaded earlier into its data folder, `claude`
on your `PATH`, or it offers to download the right package for your computer the first time an
agent needs it.

## First run

OpenBot asks how you want to use it:

- **Use OpenBot on this computer** (individual mode). OpenBot starts its own server inside the
  app, on `127.0.0.1` only, and signs you in automatically. Nothing is reachable from other
  computers. Your workspace, agents and files stay in the data folder below.
- **Connect to my organization's server** (enterprise mode). Enter your server's address
  (`https://...`); OpenBot checks that an OpenBot server answers there, then opens it. You sign
  in with your account on that server. Cookies are kept in their own session, separate from
  individual mode.

To change this later, use **File > Choose where OpenBot runs…** (on macOS: **OpenBot > Choose
where OpenBot runs…**). Switching keeps the data of the other mode; you can switch back any time.

Invite links of the form `openbot://invite?server=https://chat.example.com&token=...` open in
the app and offer to join that workspace.

## What the app adds to OpenBot

- Native notifications for mentions and direct messages, and an unread badge on the Dock
  (macOS), the launcher (Linux, where supported) or the taskbar (Windows).
- Remembers the window size and position. Links to other sites open in your browser.
- On Windows (and optionally Linux): **File > Keep running in the tray when closed**, so agents
  keep working and notifications keep arriving after you close the window.
- On macOS, closing the window keeps OpenBot (and your local agents) running; quit with ⌘Q.

The web app can use these through `window.openbotDesktop` when it runs inside the app:

```ts
interface OpenBotDesktop {
  platform: "win32" | "darwin" | "linux";
  version: string;
  mode: "individual" | "enterprise" | null;
  notify(title: string, body: string, options?: { tag?: string; path?: string; silent?: boolean }): Promise<boolean>;
  setBadge(count: number): Promise<boolean>;
  checkForUpdates(): Promise<unknown>;
  /** Called when the user clicks a notification; returns an unsubscribe function. */
  onNotificationClick(cb: (data: { tag: string | null; path: string | null }) => void): () => void;
}
```

The preload also sets `<html data-openbot-desktop="darwin|win32|linux">`, so the web app can
leave room for the macOS window buttons (the title bar is hidden on macOS).

## Updates

The app checks GitHub Releases when it starts and every 6 hours, downloads updates in the
background, and asks you to **Restart to update** when one is ready (you can also choose
**Later**; it then installs when you quit). **Get pre-release builds** in the OpenBot menu
(macOS) or Help menu (Windows, Linux) is on by default, because every commit is published as a
pre-release; turn it off to get only tagged releases.

The app does not update itself when:

- it is installed through **Nix** (NixOS, or the flake on any system): the menu shows
  "Updates are managed by Nix". Update with `nix flake update` / `nixos-rebuild switch`.
- it was installed from the **.deb** (update by installing the newer .deb) or the **.tar.gz**;
- it is the **Windows portable** build;
- `OPENBOT_DISABLE_UPDATES=1` is set (for computers managed by IT).

Self-updating macOS builds require a signed app; until builds are signed, download new versions
from the Releases page.

### NixOS

Use the OpenBot flake (`flake.nix` and `nix/` in this repository): `programs.openbot.enable = true;`
on NixOS, or the flake's desktop package with Nix on any other Linux or macOS. The app detects Nix (`/etc/NIXOS`,
`NIX_STORE`, or running from `/nix/store`) and leaves updates to Nix. Packagers can also set
`OPENBOT_NIX=1`.

## Where OpenBot keeps your data

| | Windows | macOS | Linux |
| --- | --- | --- | --- |
| App folder (`userData`) | `%APPDATA%\OpenBot` | `~/Library/Application Support/OpenBot` | `~/.config/OpenBot` (`$XDG_CONFIG_HOME/OpenBot`) |
| Local workspace (individual mode) | `%APPDATA%\OpenBot\data` | `~/Library/Application Support/OpenBot/data` | `~/.config/OpenBot/data` |
| Logs | `%APPDATA%\OpenBot\logs` | `~/Library/Logs/OpenBot` | `~/.config/OpenBot/logs` |

- `data/` holds the SQLite database, the server secret, agent folders and a downloaded copy of
  Claude Code. Back it up to keep your workspace; delete it to start over.
- `desktop-settings.json` in the app folder stores the chosen mode, server address, window
  position and update preference.
- Logs: `desktop.log` (the app) and `server.log` (the local server). **File > Open logs folder**
  opens them.

Uninstalling does not delete these folders.

## Develop

Requires Node 22.13 or later (24 recommended). From the repository root:

```sh
npm install
npm run build                      # shared, web and server
npm run build -w @openbot/desktop  # compile main/preload, copy pages, icons and the web build
npm start -w @openbot/desktop      # electron .
```

Packaging (output in `apps/desktop/release/`):

```sh
cd apps/desktop
npx electron-builder --linux dir --publish never   # quick unpacked build to check what's included
npm run dist                                       # installers for this OS (no publishing)
npm run dist:publish                               # CI: upload to a GitHub pre-release (needs GH_TOKEN)
```

- Builds publish as **pre-releases**. Set `EP_DRAFT=true` for a draft, or pass
  `-c.publish.releaseType=release` for a normal release.
- macOS arm64 and x64 are separate builds (no universal app) and can be built in one job.
  Linux x64 and arm64 can be built on one runner. There are no native modules to rebuild.
- `OPENBOT_WEB_DIR=<folder>` (development only) serves another web build;
  `OPENBOT_DESKTOP_SERVER_MODULE=<file.mjs>` (development only) runs a different server module
  that exports `startServer`.

Layout:

```
src/main/          Electron main process: windows, local server, menus, updates, deep links
src/preload/       window.openbotDesktop (and window.openbotShell for the app's own pages)
src/server-entry/  utilityProcess entry that calls startServer() from @openbot/server
static/            first-run chooser, loading and error pages (plain HTML/CSS/JS)
build/             app icon (icon.svg is the design master), entitlements
scripts/           build helpers; make-icons.mjs regenerates every icon format from the SVG geometry
```

The icon files in `build/` are generated and committed. After changing the design, run
`npm run icons -w @openbot/desktop`.
