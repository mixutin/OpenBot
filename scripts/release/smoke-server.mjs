#!/usr/bin/env node
// Smoke test: start the OpenBot server in individual mode on a free port with
// a temporary data folder, wait for GET /api/bootstrap to answer, then stop it.
// Works the same on Windows, macOS and Linux.
//
// Usage:
//   node scripts/release/smoke-server.mjs                       # apps/server/dist/cli/index.js
//   node scripts/release/smoke-server.mjs --cli path/to/cli.js
//   node scripts/release/smoke-server.mjs --bundle dist-release/openbot-server-0.1.0
//        (runs the bundle's openbot-server / openbot-server.cmd start script)
// Options:
//   --timeout <seconds>      how long to wait for the server (default 60)
//   --expect-version <v>     also run `--version` and check that it prints <v>
//   --keep-data              do not delete the temporary data folder
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { isMain, removeDir, repoRoot, runMain, UserError } from "./lib.mjs";

const isWindows = process.platform === "win32";

/** Asks the OS for a free TCP port on 127.0.0.1. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Builds the command that starts the server. */
function command(opts, extraArgs) {
  if (opts.bundle) {
    const dir = path.resolve(opts.bundle);
    const script = path.join(dir, isWindows ? "openbot-server.cmd" : "openbot-server");
    if (!existsSync(script)) throw new UserError(`start script not found: ${script}`);
    if (isWindows) {
      // .cmd files can only be started through cmd.exe (Node refuses them without a shell).
      const quoted = [`"${script}"`, ...extraArgs.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a))].join(" ");
      return { file: quoted, args: [], shell: true };
    }
    return { file: script, args: extraArgs, shell: false };
  }
  const cli = path.resolve(opts.cli ?? path.join(repoRoot, "apps", "server", "dist", "cli", "index.js"));
  if (!existsSync(cli)) {
    throw new UserError(`server CLI not found: ${cli}\nBuild it first: npm run build`);
  }
  return { file: process.execPath, args: ["--disable-warning=ExperimentalWarning", cli, ...extraArgs], shell: false };
}

function stopTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (isWindows) {
    // Kill cmd.exe and the node process it started.
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } catch {
      child.kill();
    }
  } else {
    child.kill("SIGTERM");
  }
}

function waitForExit(child, ms) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    child.once("exit", () => {
      clearTimeout(t);
      resolve(true);
    });
  });
}

async function checkVersion(opts, expected) {
  const { file, args, shell } = command(opts, ["--version"]);
  const out = await new Promise((resolve, reject) => {
    const child = spawn(file, args, { shell, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let text = "";
    child.stdout.on("data", (d) => (text += d));
    child.stderr.on("data", (d) => (text += d));
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve(text) : reject(new UserError(`--version exited with ${code}:\n${text}`))));
  });
  if (!out.includes(expected)) throw new UserError(`--version printed "${out.trim()}", expected it to contain ${expected}`);
  console.log(`ok: --version prints ${out.trim()}`);
}

export async function smoke(opts) {
  const timeoutMs = Number(opts.timeout ?? 60) * 1000;
  if (opts.expectVersion) await checkVersion(opts, opts.expectVersion);

  const port = await freePort();
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "openbot-smoke-"));
  const args = ["start", "--mode", "individual", "--host", "127.0.0.1", "--port", String(port), "--data-dir", dataDir];
  const { file, args: argv, shell } = command(opts, args);
  const env = { ...process.env, OPENBOT_DATA_DIR: dataDir, NO_COLOR: "1" };
  delete env.OPENBOT_MODE;
  delete env.OPENBOT_PORT;
  delete env.OPENBOT_HOST;

  console.log(`starting: ${shell ? file : [file, ...argv].join(" ")}`);
  const child = spawn(file, argv, { env, shell, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const log = [];
  const keep = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) if (line) log.push(line);
    if (log.length > 200) log.splice(0, log.length - 200);
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  let spawnError = null;
  child.on("error", (err) => (spawnError = err));

  const url = `http://127.0.0.1:${port}/api/bootstrap`;
  const started = Date.now();
  let body = null;
  let lastError = "";
  try {
    while (Date.now() - started < timeoutMs) {
      if (spawnError) throw new UserError(`could not start the server: ${spawnError.message}`);
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new UserError(`the server exited early (code ${child.exitCode}, signal ${child.signalCode})`);
      }
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
        const text = await res.text();
        if (res.ok) {
          body = JSON.parse(text);
          break;
        }
        lastError = `HTTP ${res.status}: ${text.slice(0, 200)}`;
      } catch (err) {
        lastError = err.cause?.code ?? err.message;
      }
      await sleep(500);
    }
    if (!body) throw new UserError(`GET ${url} did not succeed within ${timeoutMs / 1000}s (last error: ${lastError})`);
    if (body.mode !== "individual") {
      throw new UserError(`GET /api/bootstrap returned mode ${JSON.stringify(body.mode)}, expected "individual": ${JSON.stringify(body)}`);
    }
    console.log(`ok: GET /api/bootstrap answered after ${((Date.now() - started) / 1000).toFixed(1)}s: ${JSON.stringify(body)}`);
  } catch (err) {
    console.error("--- server output (last 200 lines) ---");
    console.error(log.join("\n") || "(no output)");
    console.error("--- end of server output ---");
    throw err;
  } finally {
    const wasRunning = child.exitCode === null && child.signalCode === null;
    stopTree(child);
    if (!(await waitForExit(child, 10_000))) {
      console.error("warning: the server did not stop within 10s after SIGTERM; killing it");
      child.kill("SIGKILL");
      await waitForExit(child, 5_000);
    } else if (wasRunning && child.exitCode !== null && child.exitCode !== 0 && !isWindows) {
      console.log(`note: the server exited with code ${child.exitCode} after SIGTERM`);
    }
    if (!opts.keepData) removeDir(dataDir);
  }
  console.log("smoke test passed");
}

async function main() {
  const { values } = parseArgs({
    options: {
      cli: { type: "string" },
      bundle: { type: "string" },
      timeout: { type: "string", default: "60" },
      "expect-version": { type: "string" },
      "keep-data": { type: "boolean", default: false },
    },
  });
  if (values.cli && values.bundle) throw new UserError("use either --cli or --bundle, not both");
  await smoke({
    cli: values.cli,
    bundle: values.bundle,
    timeout: values.timeout,
    expectVersion: values["expect-version"],
    keepData: values["keep-data"],
  });
}

if (isMain(import.meta.url)) runMain(main);
