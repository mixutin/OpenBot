/** Where things live, packaged and in development, plus platform facts the app branches on. */
import fs from "node:fs";
import path from "node:path";
import { app } from "electron";

/** apps/desktop/dist when unpackaged, <resources>/app.asar/dist when packaged. */
const distDir = path.resolve(__dirname, "..");

export const paths = {
  dist: distDir,
  static: path.join(distDir, "static"),
  preload: path.join(distDir, "preload", "index.js"),
  serverEntry: path.join(distDir, "server-entry", "index.mjs"),
  icon(size: 16 | 32 | 64 | 128 | 256 | 512): string {
    return path.join(distDir, "static", "icons", `${size}x${size}.png`);
  },
  page(name: "chooser" | "loading" | "error"): string {
    return path.join(distDir, "static", `${name}.html`);
  },
};

/** The built web app (index.html + assets) that the local server serves. */
export function webDir(): string | undefined {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, "web")]
    : [
        process.env.OPENBOT_WEB_DIR,
        path.resolve(distDir, "..", "web-dist"),
        path.resolve(distDir, "..", "..", "web", "dist"),
      ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, "index.html"))) return dir;
  }
  return undefined;
}

/** Local mode data (SQLite database, agent folders, downloaded Claude Code). */
export function dataDir(): string {
  return path.join(app.getPath("userData"), "data");
}

export function logsDir(): string {
  return app.getPath("logs");
}

/**
 * True on NixOS, or when this copy of the app comes from the Nix store (nixpkgs or
 * the OpenBot flake on any distro). Nix then owns updates.
 */
export function isNixManaged(): boolean {
  if (process.platform !== "linux" && process.platform !== "darwin") return false;
  if (process.env.OPENBOT_NIX === "1") return true;
  const inStore = (p: string | undefined) => !!p && p.startsWith("/nix/store/");
  if (inStore(process.execPath) || inStore(app.getAppPath()) || inStore(process.resourcesPath)) return true;
  if (process.platform === "linux") {
    if (fs.existsSync("/etc/NIXOS")) return true;
    if (process.env.NIX_STORE) return true;
  }
  return false;
}

/**
 * How this copy was installed on Linux: electron-builder writes `resources/package-type`
 * for deb/rpm/pacman; AppImage sets $APPIMAGE at runtime; anything else is a tarball or
 * a distro package.
 */
export function linuxPackageType(): "appimage" | "deb" | "rpm" | "pacman" | "other" {
  if (process.env.APPIMAGE) return "appimage";
  try {
    const t = fs.readFileSync(path.join(process.resourcesPath, "package-type"), "utf8").trim();
    if (t === "deb" || t === "rpm" || t === "pacman") return t;
  } catch {
    /* not a system package */
  }
  return "other";
}
