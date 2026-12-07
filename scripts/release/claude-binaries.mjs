#!/usr/bin/env node
// Keeps the Claude Code native binary (~430 MB, from the Agent SDK's optional
// @anthropic-ai/claude-agent-sdk-<platform>-<arch> packages) out of release
// artifacts. The server resolves Claude Code at runtime instead
// (OPENBOT_CLAUDE_PATH, a copy in the data folder, `claude` on PATH, or a
// download on first use).
//
//   node scripts/release/claude-binaries.mjs strip <dir>...   delete those packages from node_modules trees under <dir>
//   node scripts/release/claude-binaries.mjs check <dir>...   fail if a build output still contains Claude Code
//
// `check` looks for the package folders, for large `claude` / `claude.exe`
// files, and for an app.asar big enough to have the binary packed inside.
import { statSync } from "node:fs";
import path from "node:path";
import {
  CLAUDE_BINARY_PACKAGE,
  findClaudeBinaryPackages,
  formatBytes,
  isMain,
  listFiles,
  removeDir,
  runMain,
  UserError,
} from "./lib.mjs";

const MAX_CLAUDE_FILE = 50 * 1024 * 1024;
const MAX_ASAR = 300 * 1024 * 1024;

export function strip(dirs) {
  const removed = [];
  for (const dir of dirs) {
    for (const pkg of findClaudeBinaryPackages(path.resolve(dir))) {
      removeDir(pkg);
      removed.push(pkg);
    }
  }
  return removed;
}

/** Returns a list of problems (empty when the output is clean). */
export function check(dirs) {
  const problems = [];
  for (const dir of dirs) {
    const root = path.resolve(dir);
    for (const rel of listFiles(root)) {
      const parts = rel.split("/");
      const base = parts[parts.length - 1];
      if (parts.some((p) => CLAUDE_BINARY_PACKAGE.test(p))) {
        problems.push(`${path.join(root, rel)}: file from a Claude Code binary package`);
        continue;
      }
      if (base === "claude" || base === "claude.exe" || base === "app.asar") {
        const size = statSync(path.join(root, rel)).size;
        const limit = base === "app.asar" ? MAX_ASAR : MAX_CLAUDE_FILE;
        if (size > limit) {
          problems.push(`${path.join(root, rel)}: ${formatBytes(size)}, looks like it contains the Claude Code binary`);
        }
      }
    }
  }
  // Report each package folder once instead of every file in it.
  const seen = new Set();
  return problems.filter((p) => {
    const m = /^(.*?[\\/]claude-agent-sdk-[^\\/]+)[\\/]/.exec(p);
    const key = m ? m[1] : p;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

async function main() {
  const [cmd, ...dirs] = process.argv.slice(2);
  if (!["strip", "check"].includes(cmd) || dirs.length === 0) {
    throw new UserError("usage: claude-binaries.mjs strip|check <dir>...");
  }
  if (cmd === "strip") {
    const removed = strip(dirs);
    console.log(removed.length ? `removed:\n${removed.map((r) => `  ${r}`).join("\n")}` : "no Claude Code binary packages found");
    return;
  }
  const problems = check(dirs);
  if (problems.length) {
    throw new UserError(
      `release output must not contain the Claude Code binary (users download it on first use):\n` +
        problems.map((p) => `  - ${p}`).join("\n") +
        `\nExclude node_modules/@anthropic-ai/claude-agent-sdk-*/** in the electron-builder "files" config.`,
    );
  }
  console.log(`ok: no Claude Code binary in ${dirs.join(", ")}`);
}

if (isMain(import.meta.url)) runMain(main);
