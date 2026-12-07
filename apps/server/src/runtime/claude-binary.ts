/**
 * Finds the Claude Code executable for local runs, in this order:
 *
 *   1. OPENBOT_CLAUDE_PATH
 *   2. a copy OpenBot downloaded earlier: <dataDir>/claude/<version>/claude
 *   3. `claude` on PATH (if new enough for this SDK)
 *   4. the binary the Agent SDK ships in its platform package
 *   5. otherwise downloads that platform package from the npm registry
 *      (checked against the registry's integrity hash and the SDK's manifest)
 *
 * The download happens lazily on the first local run, once (single flight).
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Logger } from "../lib/logger.js";
import { RuntimeError } from "./info.js";
import { extractFileFromTarGz } from "./tar.js";

const SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
/** Oldest Claude Code that reads MCP servers from the SDK's initialize request. */
export const MIN_CLAUDE_VERSION = "2.1.326";

export type ClaudeSource = "env" | "downloaded" | "path" | "bundled" | "download";

export interface ResolvedClaude {
  path: string;
  source: ClaudeSource;
}

export interface SdkInfo {
  /** Agent SDK version; its platform packages share it. */
  sdkVersion: string;
  /** Claude Code version the SDK bundles. */
  claudeVersion: string;
  /** sha256 per platform key (e.g. "linux-x64") from the SDK's manifest.json. */
  checksums: Record<string, string>;
}

export interface ResolverDeps {
  dataDir: string;
  log: Logger;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: string;
  musl?: boolean;
  sdk?: SdkInfo;
  exists?: (file: string) => boolean;
  /** Full path of a command on PATH, or null. */
  which?: (command: string) => string | null;
  /** Output of `<file> --version`, or null if it can't run. */
  version?: (file: string) => Promise<string | null>;
  /** Path of the SDK's bundled binary, or null. */
  bundled?: () => string | null;
  /** Download the platform package and extract the binary to `dest`. */
  download?: (pkg: string, version: string, dest: string) => Promise<void>;
}

const requireHere = createRequire(import.meta.url);

function sdkDir(): string | null {
  try {
    return path.dirname(requireHere.resolve(SDK_PACKAGE));
  } catch {
    return null;
  }
}

/** Versions and checksums from the installed Agent SDK. */
export function readSdkInfo(): SdkInfo {
  const dir = sdkDir();
  const info: SdkInfo = { sdkVersion: "", claudeVersion: "", checksums: {} };
  if (!dir) return info;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { version?: string; claudeCodeVersion?: string };
    info.sdkVersion = pkg.version ?? "";
    info.claudeVersion = pkg.claudeCodeVersion ?? "";
  } catch {
    /* keep defaults */
  }
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8")) as {
      version?: string;
      platforms?: Record<string, { checksum?: string }>;
    };
    info.claudeVersion ||= manifest.version ?? "";
    for (const [key, p] of Object.entries(manifest.platforms ?? {})) if (p.checksum) info.checksums[key] = p.checksum;
  } catch {
    /* no manifest: skip the checksum check */
  }
  return info;
}

export function isMusl(): boolean {
  if (process.platform !== "linux") return false;
  const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
  return !report?.header?.glibcVersionRuntime;
}

/** "linux-x64", "linux-x64-musl", "darwin-arm64", "win32-x64", ... */
export function platformKey(platform: string, arch: string, musl: boolean): string {
  return `${platform}-${arch}${platform === "linux" && musl ? "-musl" : ""}`;
}

export const exeName = (platform: string) => (platform === "win32" ? "claude.exe" : "claude");

/** The SDK's own platform binary, unpacked from Electron's asar archive if needed. */
function bundledBinary(platform: string, arch: string, musl: boolean): string | null {
  const dir = sdkDir();
  if (!dir) return null;
  const req = createRequire(path.join(dir, "package.json"));
  const keys = platform === "linux" ? [platformKey(platform, arch, musl), platformKey(platform, arch, !musl)] : [platformKey(platform, arch, false)];
  for (const key of keys) {
    try {
      const file = req.resolve(`${SDK_PACKAGE}-${key}/${exeName(platform)}`).replace(/app\.asar([\\/])/, "app.asar.unpacked$1");
      if (fs.existsSync(file)) return file;
    } catch {
      /* not installed */
    }
  }
  return null;
}

function whichSync(command: string, env: NodeJS.ProcessEnv, platform: string): string | null {
  const exts = platform === "win32" ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const file = path.join(dir, command + ext.toLowerCase());
      try {
        const st = fs.statSync(file);
        if (st.isFile() && (platform === "win32" || st.mode & 0o111)) return file;
      } catch {
        /* keep looking */
      }
    }
  }
  return null;
}

function versionOf(file: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(file, ["--version"], { timeout: 15_000, windowsHide: true }, (err, stdout) => resolve(err ? null : String(stdout).trim()));
  });
}

/** -1, 0 or 1 comparing dotted version numbers found at the start of a string. */
export function compareVersions(a: string, b: string): number {
  const pa = (/\d+(\.\d+)*/.exec(a)?.[0] ?? "0").split(".").map(Number);
  const pb = (/\d+(\.\d+)*/.exec(b)?.[0] ?? "0").split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** sha512-<base64> style Subresource Integrity check. */
function integrityHash(integrity: string): { algorithm: string; digest: string } {
  const first = integrity.trim().split(/\s+/)[0] ?? "";
  const dash = first.indexOf("-");
  const algorithm = first.slice(0, dash);
  if (!["sha512", "sha384", "sha256", "sha1"].includes(algorithm)) throw new RuntimeError(`Unsupported package integrity "${first.slice(0, 20)}".`);
  return { algorithm, digest: first.slice(dash + 1) };
}

export interface NpmDownloadOptions {
  log: Logger;
  registry?: string;
  /** Expected sha256 of the extracted binary (from the SDK manifest), if known. */
  sha256?: string;
  fetchImpl?: typeof fetch;
  platform?: string;
}

/**
 * Download `pkg@version` from the npm registry, verify the tarball against
 * dist.integrity, and extract package/claude[.exe] to `dest`.
 */
export async function downloadFromNpm(pkg: string, version: string, dest: string, opts: NpmDownloadOptions): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const registry = (opts.registry ?? "https://registry.npmjs.org").replace(/\/+$/, "");
  const metaUrl = `${registry}/${pkg.replace("/", "%2f")}/${encodeURIComponent(version)}`;
  const metaRes = await fetchImpl(metaUrl, { headers: { accept: "application/json" } });
  if (!metaRes.ok) throw new RuntimeError(`The npm registry answered ${metaRes.status} for ${pkg}@${version}.`);
  const meta = (await metaRes.json()) as { dist?: { tarball?: string; integrity?: string } };
  const tarball = meta.dist?.tarball;
  const integrity = meta.dist?.integrity;
  if (!tarball || !integrity) throw new RuntimeError(`The npm registry has no download for ${pkg}@${version}.`);
  const expected = integrityHash(integrity);

  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tgz = `${dest}.tgz.part`;
  const part = `${dest}.part`;
  try {
    const res = await fetchImpl(tarball);
    if (!res.ok || !res.body) throw new RuntimeError(`Downloading ${pkg}@${version} failed (${res.status}).`);
    const total = Number(res.headers.get("content-length") ?? 0);
    const hash = createHash(expected.algorithm);
    let received = 0;
    let lastReported = 0;
    const progress = new Transform({
      transform(chunk: Buffer, _enc, done) {
        hash.update(chunk);
        received += chunk.length;
        const pct = total ? Math.floor((received / total) * 100) : 0;
        if (total && pct >= lastReported + 10) {
          lastReported = pct - (pct % 10);
          opts.log.info(`Downloading Claude Code: ${lastReported}% of ${Math.round(total / 1048576)} MB`);
        }
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), progress, fs.createWriteStream(tgz, { mode: 0o600 }));
    if (hash.digest("base64") !== expected.digest) throw new RuntimeError(`The downloaded ${pkg}@${version} failed its integrity check. Try again later.`);

    const exe = exeName(opts.platform ?? process.platform);
    const ok = await extractFileFromTarGz(fs.createReadStream(tgz), (p) => p === `package/${exe}`, part);
    if (!ok) throw new RuntimeError(`${pkg}@${version} doesn't contain ${exe}.`);
    if (opts.sha256) {
      const sum = createHash("sha256");
      await pipeline(fs.createReadStream(part), sum);
      if (sum.digest("hex") !== opts.sha256) throw new RuntimeError(`The downloaded Claude Code binary doesn't match the Agent SDK's checksum.`);
    }
    fs.chmodSync(part, 0o755);
    fs.renameSync(part, dest);
  } finally {
    fs.rmSync(tgz, { force: true });
    fs.rmSync(part, { force: true });
  }
}

export class ClaudeBinaryResolver {
  private resolved: ResolvedClaude | null = null;
  private pending: Promise<ResolvedClaude> | null = null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly musl: boolean;
  private readonly sdk: SdkInfo;
  private readonly exists: (file: string) => boolean;
  private readonly which: (command: string) => string | null;
  private readonly version: (file: string) => Promise<string | null>;
  private readonly bundled: () => string | null;
  private readonly download: (pkg: string, version: string, dest: string) => Promise<void>;

  constructor(private readonly deps: ResolverDeps) {
    this.env = deps.env ?? process.env;
    this.platform = deps.platform ?? process.platform;
    this.arch = deps.arch ?? process.arch;
    this.musl = deps.musl ?? isMusl();
    this.sdk = deps.sdk ?? readSdkInfo();
    this.exists = deps.exists ?? ((f) => fs.existsSync(f));
    this.which = deps.which ?? ((c) => whichSync(c, this.env, this.platform));
    this.version = deps.version ?? versionOf;
    this.bundled = deps.bundled ?? (() => bundledBinary(this.platform, this.arch, this.musl));
    const key = platformKey(this.platform, this.arch, this.musl);
    this.download =
      deps.download ??
      ((pkg, version, dest) =>
        downloadFromNpm(pkg, version, dest, {
          log: deps.log,
          registry: this.env.npm_config_registry,
          sha256: this.sdk.checksums[key],
          platform: this.platform,
        }));
  }

  /** Where a downloaded copy for this SDK's Claude Code version lives. */
  downloadPath(): string {
    return path.join(this.deps.dataDir, "claude", this.sdk.claudeVersion || this.sdk.sdkVersion || "current", exeName(this.platform));
  }

  /** The executable to run. Downloads it on first use when nothing else is found. */
  async resolve(): Promise<ResolvedClaude> {
    if (this.resolved && (this.resolved.source === "download" || this.exists(this.resolved.path))) return this.resolved;
    this.resolved = null;
    this.pending ??= this.find().finally(() => {
      this.pending = null;
    });
    this.resolved = await this.pending;
    return this.resolved;
  }

  private async find(): Promise<ResolvedClaude> {
    const fromEnv = this.env.OPENBOT_CLAUDE_PATH;
    if (fromEnv) {
      if (!this.exists(fromEnv)) throw new RuntimeError(`OPENBOT_CLAUDE_PATH points to ${fromEnv}, which doesn't exist.`, "claude_missing");
      return { path: fromEnv, source: "env" };
    }
    const downloaded = this.downloadPath();
    if (this.exists(downloaded)) return { path: downloaded, source: "downloaded" };

    const onPath = this.which("claude");
    if (onPath) {
      const v = await this.version(onPath);
      if (v && compareVersions(v, MIN_CLAUDE_VERSION) >= 0) return { path: onPath, source: "path" };
      this.deps.log.info(`Ignoring ${onPath} (${v ?? "version unknown"}): OpenBot needs Claude Code ${MIN_CLAUDE_VERSION} or newer.`);
    }

    const bundled = this.bundled();
    if (bundled) return { path: bundled, source: "bundled" };

    if (!this.sdk.sdkVersion) throw new RuntimeError("Claude Code isn't installed and the Agent SDK version is unknown, so it can't be downloaded.", "claude_missing");
    const pkg = `${SDK_PACKAGE}-${platformKey(this.platform, this.arch, this.musl)}`;
    this.deps.log.info(`Claude Code not found; downloading ${pkg}@${this.sdk.sdkVersion} into ${path.dirname(downloaded)}.`);
    try {
      await this.download(pkg, this.sdk.sdkVersion, downloaded);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new RuntimeError(`Claude Code isn't installed and downloading it failed: ${reason} Install Claude Code or set OPENBOT_CLAUDE_PATH.`, "claude_missing");
    }
    this.deps.log.info(`Claude Code downloaded to ${downloaded}.`);
    return { path: downloaded, source: "download" };
  }
}
