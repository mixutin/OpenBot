import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, before, describe, test } from "node:test";
import zlib from "node:zlib";
import { Logger } from "../../src/lib/logger.js";
import { ClaudeBinaryResolver, compareVersions, downloadFromNpm, platformKey, type ResolverDeps } from "../../src/runtime/claude-binary.js";
import { extractFileFromTarGz } from "../../src/runtime/tar.js";

const log = new Logger("silent");
const sdk = { sdkVersion: "0.3.337", claudeVersion: "2.1.337", checksums: {} };
/** Where the resolver keeps a downloaded copy (built with the platform's path separator, like the resolver). */
const DOWNLOADED = path.join("/data", "claude", "2.1.337", "claude");

/** A tar archive (ustar) with the given files; names over 100 chars get a pax header. */
function tar(files: { name: string; data: Buffer }[]): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string) => {
    const h = Buffer.alloc(512);
    h.write(name.slice(0, 99), 0);
    h.write("0000644\0", 100);
    h.write("0000000\0", 108);
    h.write("0000000\0", 116);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124);
    h.write("00000000000\0", 136);
    h.write(type, 156);
    h.write("ustar\0", 257);
    h.write("00", 263);
    h.fill(" ", 148, 156);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return h;
  };
  const pad = (n: number) => Buffer.alloc((512 - (n % 512)) % 512);
  for (const f of files) {
    if (f.name.length > 99) {
      const rec = ` path=${f.name}\n`;
      let len = rec.length + 2;
      while (`${len}${rec}`.length !== len) len++;
      const body = Buffer.from(`${len}${rec}`);
      blocks.push(header("PaxHeader", body.length, "x"), body, pad(body.length));
    }
    blocks.push(header(f.name, f.data.length, "0"), f.data, pad(f.data.length));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

function fakeDeps(over: Partial<ResolverDeps> & { files?: string[] } = {}): ResolverDeps {
  const files = new Set(over.files ?? []);
  return {
    dataDir: "/data",
    log,
    env: {},
    platform: "linux",
    arch: "x64",
    musl: false,
    sdk,
    exists: (f) => files.has(f),
    which: () => null,
    version: async () => null,
    bundled: () => null,
    download: async () => {
      throw new Error("no network in tests");
    },
    ...over,
  };
}

describe("Claude Code executable resolution", () => {
  test("OPENBOT_CLAUDE_PATH wins, and must exist", async () => {
    const r = new ClaudeBinaryResolver(
      fakeDeps({ env: { OPENBOT_CLAUDE_PATH: "/opt/claude" }, files: ["/opt/claude", DOWNLOADED], which: () => "/usr/bin/claude" }),
    );
    assert.deepEqual(await r.resolve(), { path: "/opt/claude", source: "env" });
    const missing = new ClaudeBinaryResolver(fakeDeps({ env: { OPENBOT_CLAUDE_PATH: "/nope" } }));
    await assert.rejects(missing.resolve(), /doesn't exist/);
  });

  test("then a copy downloaded earlier", async () => {
    const r = new ClaudeBinaryResolver(fakeDeps({ files: [DOWNLOADED], which: () => "/usr/bin/claude", bundled: () => "/b/claude" }));
    assert.deepEqual(await r.resolve(), { path: DOWNLOADED, source: "downloaded" });
  });

  test("then claude on PATH if new enough, else the SDK's bundled binary", async () => {
    const newer = new ClaudeBinaryResolver(fakeDeps({ which: () => "/usr/bin/claude", version: async () => "2.1.340 (Claude Code)", bundled: () => "/b/claude" }));
    assert.deepEqual(await newer.resolve(), { path: "/usr/bin/claude", source: "path" });
    const older = new ClaudeBinaryResolver(fakeDeps({ which: () => "/usr/bin/claude", version: async () => "2.0.1 (Claude Code)", bundled: () => "/b/claude" }));
    assert.deepEqual(await older.resolve(), { path: "/b/claude", source: "bundled" });
  });

  test("finally downloads the platform package, once, even with concurrent callers", async () => {
    const calls: string[][] = [];
    const files: string[] = [];
    const r = new ClaudeBinaryResolver(
      fakeDeps({
        musl: true,
        exists: (f) => files.includes(f),
        download: async (pkg, version, dest) => {
          calls.push([pkg, version, dest]);
          await new Promise((res) => setTimeout(res, 10));
          files.push(dest);
        },
      }),
    );
    const [a, b] = await Promise.all([r.resolve(), r.resolve()]);
    assert.deepEqual(a, { path: DOWNLOADED, source: "download" });
    assert.deepEqual(b, a);
    assert.deepEqual(calls, [["@anthropic-ai/claude-agent-sdk-linux-x64-musl", "0.3.337", DOWNLOADED]]);
    assert.equal((await r.resolve()).path, a.path);
    assert.equal(calls.length, 1);
  });

  test("a failed download explains what to do", async () => {
    const r = new ClaudeBinaryResolver(fakeDeps());
    await assert.rejects(r.resolve(), /downloading it failed: no network in tests.*OPENBOT_CLAUDE_PATH/);
  });

  test("helpers", () => {
    assert.equal(platformKey("linux", "arm64", true), "linux-arm64-musl");
    assert.equal(platformKey("darwin", "arm64", true), "darwin-arm64");
    assert.equal(compareVersions("2.1.337 (Claude Code)", "2.1.326"), 1);
    assert.equal(compareVersions("2.1.326", "2.1.326"), 0);
    assert.equal(compareVersions("1.9", "2.1.326"), -1);
  });
});

describe("tar extraction", () => {
  test("extracts one file, including long pax names", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-tar-"));
    try {
      const long = `package/${"d".repeat(120)}/claude`;
      const archive = zlib.gzipSync(
        tar([
          { name: "package/README.md", data: Buffer.from("readme") },
          { name: long, data: Buffer.alloc(1500, 7) },
          { name: "package/claude", data: Buffer.from("#!/bin/sh\necho hi\n") },
        ]),
      );
      // Feed it in small chunks to exercise header/body boundaries.
      const chunks: Buffer[] = [];
      for (let i = 0; i < archive.length; i += 7) chunks.push(archive.subarray(i, i + 7));
      const dest = path.join(dir, "out");
      assert.equal(await extractFileFromTarGz(Readable.from(chunks), (p) => p === long, dest), true);
      assert.deepEqual(fs.readFileSync(dest), Buffer.alloc(1500, 7));
      const dest2 = path.join(dir, "out2");
      assert.equal(await extractFileFromTarGz(Readable.from([archive]), (p) => p === "package/claude", dest2), true);
      assert.equal(fs.readFileSync(dest2, "utf8"), "#!/bin/sh\necho hi\n");
      assert.equal(await extractFileFromTarGz(Readable.from([archive]), (p) => p === "package/nope", path.join(dir, "x")), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("npm download", () => {
  const binary = Buffer.from("#!/bin/sh\necho fake claude\n");
  const tgz = zlib.gzipSync(tar([{ name: "package/package.json", data: Buffer.from("{}") }, { name: "package/claude", data: binary }]));
  let integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
  let server: http.Server;
  let registry = "";
  let dir = "";
  const requested: string[] = [];

  before(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-dl-"));
    server = http.createServer((req, res) => {
      requested.push(req.url!);
      if (req.url === "/@anthropic-ai%2fclaude-agent-sdk-linux-x64/0.3.337") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ dist: { tarball: `${registry}/t.tgz`, integrity } }));
      }
      if (req.url === "/t.tgz") {
        res.writeHead(200, { "content-length": tgz.length });
        return res.end(tgz);
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("verifies integrity and checksum, then installs the binary", async () => {
    const dest = path.join(dir, "2.1.337", "claude");
    const sha256 = createHash("sha256").update(binary).digest("hex");
    await downloadFromNpm("@anthropic-ai/claude-agent-sdk-linux-x64", "0.3.337", dest, { log, registry, sha256, platform: "linux" });
    assert.deepEqual(fs.readFileSync(dest), binary);
    if (process.platform !== "win32") assert.equal(fs.statSync(dest).mode & 0o777, 0o755);
    assert.deepEqual(fs.readdirSync(path.dirname(dest)), ["claude"]);
  });

  test("refuses a tarball that doesn't match the registry's integrity", async () => {
    const dest = path.join(dir, "bad", "claude");
    integrity = `sha512-${createHash("sha512").update("something else").digest("base64")}`;
    await assert.rejects(downloadFromNpm("@anthropic-ai/claude-agent-sdk-linux-x64", "0.3.337", dest, { log, registry, platform: "linux" }), /integrity/);
    assert.equal(fs.existsSync(dest), false);
    assert.deepEqual(fs.readdirSync(path.dirname(dest)), []);
  });

  test("refuses a binary that doesn't match the SDK manifest checksum", async () => {
    integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
    const dest = path.join(dir, "sum", "claude");
    await assert.rejects(
      downloadFromNpm("@anthropic-ai/claude-agent-sdk-linux-x64", "0.3.337", dest, { log, registry, sha256: "0".repeat(64), platform: "linux" }),
      /checksum/,
    );
    assert.equal(fs.existsSync(dest), false);
  });
});
