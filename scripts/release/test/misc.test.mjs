import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { missingInputs, POSIX_START, WINDOWS_START } from "../bundle-server.mjs";
import { writeChecksums } from "../checksums.mjs";
import { check, strip } from "../claude-binaries.mjs";
import { selectForDeletion } from "../prune-prereleases.mjs";
import { describeAssets, renderNotes } from "../release-notes.mjs";

const tmpdir = (p) => mkdtempSync(path.join(os.tmpdir(), p));

test("checksums match sha256sum format", async () => {
  const dir = tmpdir("sums-");
  writeFileSync(path.join(dir, "b.txt"), "hello\n");
  writeFileSync(path.join(dir, "a.bin"), "");
  const text = await writeChecksums(dir);
  assert.equal(
    text,
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  a.bin\n" +
      "5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03  b.txt\n",
  );
  assert.equal(readFileSync(path.join(dir, "SHA256SUMS.txt"), "utf8"), text);
  // Re-running does not checksum the sums file itself.
  assert.equal(await writeChecksums(dir), text);
  if (spawnSync("sha256sum", ["--version"]).status === 0) {
    execFileSync("sha256sum", ["-c", "SHA256SUMS.txt"], { cwd: dir, stdio: "ignore" });
  }
});

test("prune keeps the newest N automatic pre-releases and never touches others", () => {
  const releases = [];
  for (let i = 1; i <= 25; i++) {
    releases.push({ id: i, tag_name: `v0.1.0-build.${i}`, prerelease: true, draft: false, created_at: `2026-12-${String(i).padStart(2, "0")}T00:00:00Z` });
  }
  releases.push({ id: 100, tag_name: "v0.1.0", prerelease: false, draft: false, created_at: "2026-11-01T00:00:00Z" });
  releases.push({ id: 101, tag_name: "v0.2.0-rc.1", prerelease: true, draft: false, created_at: "2026-11-02T00:00:00Z" });
  releases.push({ id: 102, tag_name: "v0.1.0-build.0", prerelease: false, draft: false, created_at: "2026-10-01T00:00:00Z" });
  releases.push({ id: 103, tag_name: "v0.1.0-build.999", prerelease: true, draft: true, created_at: "2026-10-01T00:00:00Z" });
  const doomed = selectForDeletion(releases, 20);
  assert.deepEqual(doomed.map((r) => r.id), [5, 4, 3, 2, 1]);
  assert.equal(selectForDeletion(releases, 30).length, 0);
  assert.throws(() => selectForDeletion(releases, -1));
});

test("release notes list downloads and commits", () => {
  const assets = [
    "OpenBot-Setup-0.2.1-build.4.exe",
    "OpenBot-Setup-0.2.1-build.4.exe.blockmap",
    "OpenBot-0.2.1-build.4-arm64.dmg",
    "OpenBot-0.2.1-build.4-arm64-mac.zip",
    "OpenBot-0.2.1-build.4.dmg",
    "OpenBot-0.2.1-build.4-mac.zip",
    "OpenBot-0.2.1-build.4.AppImage",
    "OpenBot-0.2.1-build.4-arm64.AppImage",
    "openbot-desktop_0.2.1-build.4_amd64.deb",
    "openbot-desktop_0.2.1-build.4_arm64.deb",
    "openbot-desktop-0.2.1-build.4.tar.gz",
    "openbot-desktop-0.2.1-build.4-arm64.tar.gz",
    "openbot-server-0.2.1-build.4.tar.gz",
    "openbot-server-0.2.1-build.4.zip",
    "latest.yml",
    "SHA256SUMS.txt",
  ];
  const rows = Object.fromEntries(describeAssets(assets));
  assert.deepEqual(rows["Windows (x64) installer"], ["OpenBot-Setup-0.2.1-build.4.exe"]);
  assert.deepEqual(rows["macOS Apple silicon"], ["OpenBot-0.2.1-build.4-arm64.dmg", "OpenBot-0.2.1-build.4-arm64-mac.zip"]);
  assert.deepEqual(rows["macOS Intel"], ["OpenBot-0.2.1-build.4.dmg", "OpenBot-0.2.1-build.4-mac.zip"]);
  assert.deepEqual(rows["Linux x64"], ["OpenBot-0.2.1-build.4.AppImage", "openbot-desktop_0.2.1-build.4_amd64.deb", "openbot-desktop-0.2.1-build.4.tar.gz"]);
  assert.deepEqual(rows["Linux arm64"], ["OpenBot-0.2.1-build.4-arm64.AppImage", "openbot-desktop_0.2.1-build.4_arm64.deb", "openbot-desktop-0.2.1-build.4-arm64.tar.gz"]);
  assert.deepEqual(rows["Server bundle (any OS, needs Node.js 22.13+)"], ["openbot-server-0.2.1-build.4.tar.gz", "openbot-server-0.2.1-build.4.zip"]);

  const notes = renderNotes({
    version: "0.2.1-build.4",
    sha: "0123456789abcdef0123456789abcdef01234567",
    prerelease: true,
    branch: "main",
    repo: "o/r",
    runUrl: "https://example.invalid/run/1",
    assets,
    images: "ghcr.io/o",
    prev: "v0.2.1-build.3",
    commits: [{ short: "abc1234", author: "Ann", subject: "Fix the thing" }],
  });
  assert.match(notes, /Automatic pre-release built from `main` at \[`0123456`\]/);
  assert.match(notes, /## Changes since v0\.2\.1-build\.3/);
  assert.match(notes, /- Fix the thing \(\[abc1234\]\(https:\/\/github\.com\/o\/r\/commit\/abc1234\), Ann\)/);
  assert.match(notes, /docker pull ghcr\.io\/o\/openbot-server:0\.2\.1-build\.4/);
});

test("claude binary guard strips and detects binary packages", () => {
  const root = tmpdir("claude-");
  const pkg = path.join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk-linux-x64");
  const nested = path.join(root, "apps", "x", "node_modules", "@anthropic-ai", "claude-agent-sdk-darwin-arm64");
  const keep = path.join(root, "node_modules", "@anthropic-ai", "claude-agent-sdk");
  for (const d of [pkg, nested, keep]) {
    mkdirSync(d, { recursive: true });
    writeFileSync(path.join(d, "package.json"), "{}");
  }
  assert.equal(check([root]).length, 2);
  assert.equal(strip([root]).length, 2);
  assert.deepEqual(check([root]), []);
  assert.deepEqual(readFileSync(path.join(keep, "package.json"), "utf8"), "{}");
});

test("server bundle start scripts", () => {
  assert.ok(WINDOWS_START.includes("\r\n"));
  assert.ok(!WINDOWS_START.replace(/\r\n/g, "").includes("\n"), "only CRLF line endings");
  assert.match(WINDOWS_START, /--disable-warning=ExperimentalWarning "%~dp0apps\\server\\dist\\cli\\index\.js" %\*/);
  assert.match(POSIX_START, /^#!\/bin\/sh\n/);
  assert.match(POSIX_START, /exec "\$node" --disable-warning=ExperimentalWarning "\$dir\/apps\/server\/dist\/cli\/index\.js" "\$@"/);
  if (process.platform !== "win32") {
    const res = spawnSync("sh", ["-n"], { input: POSIX_START });
    assert.equal(res.status, 0, String(res.stderr));
  }
  const empty = tmpdir("bundle-");
  assert.ok(missingInputs(empty).some(([rel]) => rel === "apps/server/dist/cli/index.js"));
});
