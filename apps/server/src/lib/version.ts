/** The @openbot/server package version, read once from package.json. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Package root: works from both src/lib (tsx) and dist/lib (built). */
export const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function readVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const VERSION = readVersion();
