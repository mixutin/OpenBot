// Small helpers shared by the release scripts. Node built-ins only, so the
// scripts run on a bare runner without `npm ci`.
import { createHash } from "node:crypto";
import { appendFileSync, createReadStream, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Repository root (scripts/release/../..). */
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** A failure the user can fix: printed without a stack trace. */
export class UserError extends Error {
  name = "UserError";
}

/** Runs `main` and turns errors into a clean message plus exit code 1. */
export async function runMain(main) {
  try {
    await main();
  } catch (err) {
    if (err instanceof UserError) {
      console.error(`error: ${err.message}`);
    } else {
      console.error(err);
    }
    process.exitCode = 1;
  }
}

/** True when this module is the script Node was started with. */
export function isMain(importMetaUrl) {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === fileURLToPath(importMetaUrl);
}

export function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** SHA-256 (hex) of a file, streamed. */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("error", reject)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** Recursively lists regular files under `dir` (paths relative to `dir`, forward slashes). */
export function listFiles(dir, { skipDir = () => false } = {}) {
  const out = [];
  const walk = (rel) => {
    for (const entry of readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!skipDir(childRel, entry.name)) walk(childRel);
      } else if (entry.isFile()) {
        out.push(childRel);
      }
    }
  };
  walk("");
  return out.sort();
}

/**
 * The Claude Code native binary packages (~430 MB each) that the Agent SDK
 * pulls in as optional dependencies. Release artifacts must never contain
 * them: the server finds or downloads Claude Code at runtime instead.
 */
export const CLAUDE_BINARY_PACKAGE = /^claude-agent-sdk-(darwin|linux|win32)-[a-z0-9]+(-musl)?$/;

/**
 * Finds `@anthropic-ai/claude-agent-sdk-<platform>-<arch>` folders in every
 * node_modules tree under `root` (including nested node_modules).
 */
export function findClaudeBinaryPackages(root) {
  const found = [];
  const visit = (dir, depth) => {
    if (depth > 12 || !existsSync(dir)) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === "@anthropic-ai" && path.basename(dir) === "node_modules") {
        for (const pkg of readdirSync(full, { withFileTypes: true })) {
          if (pkg.isDirectory() && CLAUDE_BINARY_PACKAGE.test(pkg.name)) found.push(path.join(full, pkg.name));
        }
      }
      if (entry.name === ".git" || entry.name === ".bin") continue;
      visit(full, depth + 1);
    }
  };
  visit(root, 0);
  return found.sort();
}

export function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Writes `key=value` lines to $GITHUB_OUTPUT when running in GitHub Actions. */
export function writeGithubOutputs(outputs, file = process.env.GITHUB_OUTPUT) {
  if (!file) return false;
  const lines = Object.entries(outputs).map(([k, v]) => {
    const value = String(v);
    if (value.includes("\n")) throw new Error(`output ${k} must be a single line`);
    return `${k}=${value}\n`;
  });
  appendFileSync(file, lines.join(""));
  return true;
}

/** Formats a byte count, e.g. 12.3 MB. */
export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB"];
  let v = n;
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(1)} ${units[i]}`;
}
