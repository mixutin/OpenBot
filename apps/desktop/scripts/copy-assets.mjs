#!/usr/bin/env node
/**
 * Build step after `tsc`:
 *  - static/ (chooser, loading and error pages)  -> dist/static/
 *  - build/icons/*.png + badge dots               -> dist/static/icons/
 *  - Instrument Sans (from the web app's deps)    -> dist/static/fonts/ (optional; system-ui fallback)
 *  - apps/web/dist (the built web app)            -> web-dist/ (packaged as resources/web)
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist");
const staticOut = path.join(dist, "static");

function copyDir(from, to) {
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(from, to, { recursive: true });
}

copyDir(path.join(root, "static"), staticOut);

const icons = path.join(staticOut, "icons");
fs.mkdirSync(icons, { recursive: true });
for (const f of fs.readdirSync(path.join(root, "build", "icons"))) {
  if (f.endsWith(".png")) fs.copyFileSync(path.join(root, "build", "icons", f), path.join(icons, f));
}
for (const f of ["badge-dot.png", "badge-dot@2x.png"]) {
  fs.copyFileSync(path.join(root, "build", f), path.join(icons, f));
}

// Instrument Sans (SIL OFL 1.1), the web app's UI font, if it is installed.
try {
  const webRequire = createRequire(path.resolve(root, "..", "web", "package.json"));
  const pkgDir = path.dirname(webRequire.resolve("@fontsource-variable/instrument-sans/package.json"));
  const files = path.join(pkgDir, "files");
  const font = fs.readdirSync(files).find((f) => /latin-wght-normal\.woff2$/.test(f) && !f.includes("ext"));
  if (font) {
    fs.mkdirSync(path.join(staticOut, "fonts"), { recursive: true });
    fs.copyFileSync(path.join(files, font), path.join(staticOut, "fonts", "instrument-sans.woff2"));
    const license = ["LICENSE", "LICENSE.md", "OFL.txt"].map((n) => path.join(pkgDir, n)).find((p) => fs.existsSync(p));
    if (license) fs.copyFileSync(license, path.join(staticOut, "fonts", "LICENSE-instrument-sans.txt"));
  }
} catch {
  console.warn("[desktop] Instrument Sans not found; the desktop pages will use the system font.");
}

// The web app the local server serves.
const webSrc = process.env.OPENBOT_WEB_DIST ?? path.resolve(root, "..", "web", "dist");
const webOut = path.join(root, "web-dist");
if (fs.existsSync(path.join(webSrc, "index.html"))) {
  copyDir(webSrc, webOut);
  console.log(`[desktop] copied web app from ${path.relative(root, webSrc)}`);
} else {
  console.warn(
    `[desktop] WARNING: no web build at ${webSrc}. Run "npm run build -w @openbot/web" first;` +
      " the packaged app needs it for individual mode.",
  );
  fs.mkdirSync(webOut, { recursive: true });
}
