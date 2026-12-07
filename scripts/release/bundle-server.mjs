#!/usr/bin/env node
// Builds the portable server bundle: openbot-server-<version>/ plus .tar.gz and .zip.
//
//   openbot-server-<version>/
//     openbot-server            POSIX start script   (node --disable-warning=ExperimentalWarning ...)
//     openbot-server.cmd        Windows start script
//     apps/server/dist, apps/server/package.json
//     apps/web/dist             the web app the server serves
//     packages/shared/dist, packages/shared/package.json
//     node_modules/             production dependencies only, no Claude Code binaries
//     package.json, README.md, LICENSE, VERSION
//
// The bundle is plain JavaScript and works on every OS and CPU with Node >= 22.13.
// The Claude Code native binary (~430 MB per platform) is NOT included: the
// server uses OPENBOT_CLAUDE_PATH, a copy in its data folder, `claude` on PATH,
// or downloads the right one on first use.
//
// Run `npm ci && npm run build` first. Usage:
//   node scripts/release/bundle-server.mjs [--version 0.1.0] [--out dist-release]
//        [--name openbot-server-0.1.0] [--no-archive] [--dry-run]
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  findClaudeBinaryPackages,
  formatBytes,
  isMain,
  readJson,
  removeDir,
  repoRoot,
  runMain,
  UserError,
} from "./lib.mjs";

/** Build outputs the bundle needs, relative to the repository root. */
export const REQUIRED_INPUTS = [
  ["apps/server/dist/cli/index.js", "server CLI (npm run build -w @openbot/server)"],
  ["apps/server/dist/index.js", "server entry (npm run build -w @openbot/server)"],
  ["apps/server/package.json", "server package.json"],
  ["apps/web/dist/index.html", "web app (npm run build -w @openbot/web)"],
  ["packages/shared/dist/index.js", "shared package (npm run build -w @openbot/shared)"],
  ["packages/shared/package.json", "shared package.json"],
  ["package.json", "root package.json"],
  ["package-lock.json", "root package-lock.json"],
  ["README.md", "README"],
  ["LICENSE", "LICENSE"],
];

export function missingInputs(root = repoRoot) {
  return REQUIRED_INPUTS.filter(([rel]) => !existsSync(path.join(root, rel)));
}

export const POSIX_START = `#!/bin/sh
# OpenBot server start script. Passes all arguments to the openbot CLI, e.g.
#   ./openbot-server start --mode enterprise --port 7420 --data-dir /var/lib/openbot
# Set OPENBOT_NODE to use a specific Node.js (>= 22.13) binary.
set -e
self="$0"
# Follow symlinks (e.g. /usr/local/bin/openbot-server -> this file).
while [ -h "$self" ]; do
  link=$(ls -ld "$self" | sed 's/.* -> //')
  case "$link" in
    /*) self="$link" ;;
    *) self="$(dirname "$self")/$link" ;;
  esac
done
dir=$(CDPATH= cd -- "$(dirname -- "$self")" && pwd)
node="\${OPENBOT_NODE:-node}"
if ! command -v "$node" >/dev/null 2>&1; then
  echo "openbot-server: Node.js was not found. Install Node.js 22.13 or newer (24 LTS recommended) or set OPENBOT_NODE." >&2
  exit 127
fi
exec "$node" --disable-warning=ExperimentalWarning "$dir/apps/server/dist/cli/index.js" "$@"
`;

// Windows batch files need CRLF line endings.
export const WINDOWS_START = [
  "@echo off",
  "rem OpenBot server start script. Passes all arguments to the openbot CLI, e.g.",
  "rem   openbot-server.cmd start --mode individual",
  "rem Set OPENBOT_NODE to use a specific Node.js (>= 22.13) executable.",
  "setlocal",
  'set "OPENBOT_NODE_EXE=node"',
  'if defined OPENBOT_NODE set "OPENBOT_NODE_EXE=%OPENBOT_NODE%"',
  '"%OPENBOT_NODE_EXE%" --disable-warning=ExperimentalWarning "%~dp0apps\\server\\dist\\cli\\index.js" %*',
  "exit /b %ERRORLEVEL%",
  "",
].join("\r\n");

function run(cmd, args, cwd) {
  const res = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" && cmd === "npm" });
  if (res.error) throw new UserError(`${cmd} failed to start: ${res.error.message}`);
  if (res.status !== 0) throw new UserError(`${cmd} ${args.join(" ")} exited with code ${res.status}`);
}

function hasCommand(cmd, args = ["--version"]) {
  const res = spawnSync(cmd, args, { stdio: "ignore" });
  return !res.error && res.status === 0;
}

function dirSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) total += statSync(full).size;
  }
  return total;
}

/** Lists symlinks under dir (zip archives and Windows can't carry them). */
function findSymlinks(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) out.push(full);
    else if (entry.isDirectory()) findSymlinks(full, out);
  }
  return out;
}

/** Removes .bin folders (symlinks) and empty folders left by omitted packages. */
function pruneNodeModules(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (!entry.isDirectory()) continue;
    if (entry.name === ".bin") {
      removeDir(full);
      continue;
    }
    pruneNodeModules(full);
    if (readdirSync(full).length === 0) rmSync(full, { recursive: true, force: true });
  }
}

function copy(rel, stage) {
  cpSync(path.join(repoRoot, rel), path.join(stage, rel), { recursive: true });
}

/** Installs production dependencies of @openbot/server into the staging folder. */
function installProductionDeps(stage, rootPkg) {
  // npm ci needs every workspace's package.json to match the lockfile.
  const workspaces = (rootPkg.workspaces ?? []).filter((ws) => existsSync(path.join(repoRoot, ws, "package.json")));
  for (const ws of workspaces) {
    mkdirSync(path.join(stage, ws), { recursive: true });
    cpSync(path.join(repoRoot, ws, "package.json"), path.join(stage, ws, "package.json"));
  }
  cpSync(path.join(repoRoot, "package-lock.json"), path.join(stage, "package-lock.json"));
  writeFileSync(path.join(stage, "package.json"), JSON.stringify({ ...rootPkg, scripts: {} }, null, 2) + "\n");

  // --omit=optional skips the Claude Code binaries (optional deps of the Agent SDK)
  // and optional native addons (cpu-features); --ignore-scripts keeps the bundle
  // free of per-platform build output.
  run(
    "npm",
    [
      "ci",
      "--omit=dev",
      "--omit=optional",
      "--ignore-scripts",
      "--no-bin-links",
      "--no-audit",
      "--no-fund",
      "--workspace",
      "@openbot/server",
      "--include-workspace-root=false",
    ],
    stage,
  );

  // Workspaces are symlinked into node_modules; replace @openbot/shared with a
  // real copy and drop the others (the server is started by path).
  const scope = path.join(stage, "node_modules", "@openbot");
  if (existsSync(scope)) {
    for (const name of readdirSync(scope)) rmSync(path.join(scope, name), { recursive: true, force: true });
  }
  mkdirSync(path.join(scope, "shared"), { recursive: true });
  cpSync(path.join(repoRoot, "packages/shared/package.json"), path.join(scope, "shared", "package.json"));
  cpSync(path.join(repoRoot, "packages/shared/dist"), path.join(scope, "shared", "dist"), { recursive: true });

  pruneNodeModules(path.join(stage, "node_modules"));
  for (const ws of workspaces) {
    // Keep only what the bundle uses from each workspace folder.
    if (ws === "apps/server" || ws === "packages/shared" || ws === "apps/web") continue;
    removeDir(path.join(stage, ws));
  }
  removeDir(path.join(stage, "package-lock.json"));
}

function archive(outDir, name) {
  const tgz = path.join(outDir, `${name}.tar.gz`);
  const zip = path.join(outDir, `${name}.zip`);
  rmSync(tgz, { force: true });
  rmSync(zip, { force: true });
  run("tar", ["-czf", `${name}.tar.gz`, name], outDir);
  if (hasCommand("zip", ["-v"])) {
    run("zip", ["-q", "-r", "-X", `${name}.zip`, name], outDir);
  } else {
    let version = "";
    try {
      version = execFileSync("tar", ["--version"], { encoding: "utf8" });
    } catch {}
    if (!/bsdtar/i.test(version)) {
      throw new UserError("cannot create the .zip: install `zip` (or run where tar is bsdtar, e.g. Windows or macOS)");
    }
    run("tar", ["--format", "zip", "-cf", `${name}.zip`, name], outDir);
  }
  return [tgz, zip];
}

export async function bundle(opts) {
  const serverPkg = readJson(path.join(repoRoot, "apps/server/package.json"));
  const version = opts.version ?? serverPkg.version;
  const name = opts.name ?? `openbot-server-${version}`;
  const outDir = path.resolve(opts.out ?? path.join(repoRoot, "dist-release"));
  const stage = path.join(outDir, name);

  const missing = missingInputs();
  if (opts.dryRun) {
    console.log(`version: ${version}\nstaging: ${stage}\narchives: ${opts.archive ? `${name}.tar.gz, ${name}.zip` : "(none)"}`);
    for (const [rel, what] of REQUIRED_INPUTS) {
      console.log(`  ${missing.some(([m]) => m === rel) ? "MISSING" : "ok     "} ${rel}  (${what})`);
    }
  }
  if (missing.length) {
    throw new UserError(
      `cannot build the server bundle, these build outputs are missing:\n` +
        missing.map(([rel, what]) => `  - ${rel}: ${what}`).join("\n") +
        `\nRun "npm ci && npm run build" in ${repoRoot} first.`,
    );
  }
  if (opts.dryRun) {
    console.log("dry run: all inputs present, nothing written");
    return { version, stage, archives: [] };
  }

  const rootPkg = readJson(path.join(repoRoot, "package.json"));
  removeDir(stage);
  mkdirSync(stage, { recursive: true });

  console.log(`installing production dependencies into ${stage}`);
  installProductionDeps(stage, rootPkg);

  console.log("copying build outputs");
  for (const rel of ["apps/server/dist", "apps/web/dist", "packages/shared/dist", "packages/shared/package.json"]) copy(rel, stage);
  rmSync(path.join(stage, "apps/web/package.json"), { force: true });
  for (const f of ["README.md", "LICENSE"]) cpSync(path.join(repoRoot, f), path.join(stage, f));

  // Stamp the version the CLI reports (`openbot --version` reads this file).
  const { devDependencies: _d, scripts: _s, ...serverMeta } = serverPkg;
  writeFileSync(path.join(stage, "apps/server/package.json"), JSON.stringify({ ...serverMeta, version }, null, 2) + "\n");
  writeFileSync(
    path.join(stage, "package.json"),
    JSON.stringify(
      {
        name: "openbot-server",
        version,
        private: true,
        description: rootPkg.description,
        license: rootPkg.license,
        type: "module",
        engines: rootPkg.engines,
        bin: { openbot: "apps/server/dist/cli/index.js" },
        scripts: { start: "node --disable-warning=ExperimentalWarning apps/server/dist/cli/index.js start" },
      },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(path.join(stage, "VERSION"), `${version}\n`);
  writeFileSync(path.join(stage, "openbot-server"), POSIX_START);
  chmodSync(path.join(stage, "openbot-server"), 0o755);
  writeFileSync(path.join(stage, "openbot-server.cmd"), WINDOWS_START);

  // Safety checks.
  const binaries = findClaudeBinaryPackages(stage);
  for (const dir of binaries) removeDir(dir);
  if (binaries.length) console.log(`removed Claude Code binary packages: ${binaries.map((b) => path.relative(stage, b)).join(", ")}`);
  const links = findSymlinks(stage);
  if (links.length) {
    throw new UserError(`the bundle must not contain symlinks:\n${links.map((l) => `  ${path.relative(stage, l)}`).join("\n")}`);
  }
  if (!lstatSync(path.join(stage, "node_modules", "@openbot", "shared", "dist", "index.js")).isFile()) {
    throw new UserError("node_modules/@openbot/shared was not staged");
  }

  console.log(`staged ${name}: ${formatBytes(dirSize(stage))}`);
  let archives = [];
  if (opts.archive) {
    archives = archive(outDir, name);
    for (const a of archives) console.log(`wrote ${path.relative(process.cwd(), a) || a}: ${formatBytes(statSync(a).size)}`);
  }
  return { version, stage, archives };
}

async function main() {
  const { values } = parseArgs({
    options: {
      version: { type: "string" },
      out: { type: "string" },
      name: { type: "string" },
      "no-archive": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
    },
  });
  await bundle({
    version: values.version,
    out: values.out,
    name: values.name,
    archive: !values["no-archive"],
    dryRun: values["dry-run"],
  });
}

if (isMain(import.meta.url)) runMain(main);
