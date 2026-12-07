import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { collect, mergeManifests, parseManifest, parseScalar } from "../merge-update-manifests.mjs";

// Exactly what electron-builder 26 writes (builder-util serializeToYaml = js-yaml dump).
const MAC_ARM64 = `version: 0.2.1-build.42
files:
  - url: OpenBot-0.2.1-build.42-arm64-mac.zip
    sha512: aaa+/==
    size: 123
    blockMapSize: 4
  - url: OpenBot-0.2.1-build.42-arm64.dmg
    sha512: bbb==
    size: 456
path: OpenBot-0.2.1-build.42-arm64-mac.zip
sha512: aaa+/==
releaseDate: '2026-12-07T10:05:00.000Z'
`;
const MAC_X64 = `version: 0.2.1-build.42
files:
  - url: OpenBot-0.2.1-build.42-mac.zip
    sha512: ccc==
    size: 789
  - url: OpenBot-0.2.1-build.42.dmg
    sha512: ddd==
    size: 1011
path: OpenBot-0.2.1-build.42-mac.zip
sha512: ccc==
releaseNotes: |-
  Line one
  Line: two

  - three
releaseDate: '2026-12-07T10:00:00.000Z'
`;
const LINUX_X64 = `version: 0.2.1-build.42
files:
  - url: OpenBot-0.2.1-build.42.AppImage
    sha512: eee==
    size: 1
  - url: openbot-desktop_0.2.1-build.42_amd64.deb
    sha512: fff==
    size: 2
path: OpenBot-0.2.1-build.42.AppImage
sha512: eee==
releaseDate: '2026-12-07T10:01:00.000Z'
`;
const LINUX_ARM64 = LINUX_X64.replace(/OpenBot-0\.2\.1-build\.42\.AppImage/g, "OpenBot-0.2.1-build.42-arm64.AppImage")
  .replace("amd64.deb", "arm64.deb")
  .replace(/eee==/g, "ggg==")
  .replace("fff==", "hhh==");
const WIN = `version: 0.2.1-build.42
files:
  - url: OpenBot-Setup-0.2.1-build.42.exe
    sha512: iii==
    size: 3
path: OpenBot-Setup-0.2.1-build.42.exe
sha512: iii==
releaseDate: '2026-12-07T10:02:00.000Z'
`;

function loadYaml() {
  // js-yaml comes with electron-builder (a dev dependency of apps/desktop). Optional here.
  try {
    return createRequire(import.meta.url)("js-yaml");
  } catch {
    return null;
  }
}

test("parseScalar handles plain and quoted values", () => {
  assert.equal(parseScalar(" 0.1.0"), "0.1.0");
  assert.equal(parseScalar(" 'it''s'"), "it's");
  assert.equal(parseScalar(' "a\\"b"'), 'a"b');
});

test("parses an electron-builder manifest", () => {
  const m = parseManifest(MAC_X64);
  assert.equal(m.version, "0.2.1-build.42");
  assert.equal(m.releaseDate, "2026-12-07T10:00:00.000Z");
  assert.deepEqual(m.files.map((f) => f.url), ["OpenBot-0.2.1-build.42-mac.zip", "OpenBot-0.2.1-build.42.dmg"]);
  assert.equal(parseManifest("foo: bar\n"), null);
});

test("merges latest-mac.yml from arm64 and x64 jobs", () => {
  const merged = mergeManifests([
    { name: "arm64/latest-mac.yml", text: MAC_ARM64 },
    { name: "x64/latest-mac.yml", text: MAC_X64 },
  ]);
  const m = parseManifest(merged);
  assert.deepEqual(
    m.files.map((f) => f.url),
    [
      "OpenBot-0.2.1-build.42-mac.zip",
      "OpenBot-0.2.1-build.42.dmg",
      "OpenBot-0.2.1-build.42-arm64-mac.zip",
      "OpenBot-0.2.1-build.42-arm64.dmg",
    ],
  );
  // Legacy fields come from the x64 manifest; newest releaseDate wins.
  assert.match(merged, /^path: OpenBot-0\.2\.1-build\.42-mac\.zip$/m);
  assert.match(merged, /^releaseDate: '2026-12-07T10:05:00\.000Z'$/m);
  assert.match(merged, /^ {4}blockMapSize: 4$/m);
  // Blank line inside the releaseNotes block scalar is kept.
  assert.match(merged, /Line: two\n\n {2}- three/);

  const yaml = loadYaml();
  if (yaml) {
    const doc = yaml.load(merged);
    assert.equal(doc.version, "0.2.1-build.42");
    assert.equal(doc.files.length, 4);
    assert.deepEqual(doc.files[2], { url: "OpenBot-0.2.1-build.42-arm64-mac.zip", sha512: "aaa+/==", size: 123, blockMapSize: 4 });
    assert.equal(doc.releaseNotes, "Line one\nLine: two\n\n- three");
    assert.equal(doc.sha512, "ccc==");
  }
});

test("order of inputs does not change the primary manifest", () => {
  const a = mergeManifests([{ name: "a", text: MAC_X64 }, { name: "b", text: MAC_ARM64 }]);
  const b = mergeManifests([{ name: "b", text: MAC_ARM64 }, { name: "a", text: MAC_X64 }]);
  assert.equal(a, b);
});

test("refuses to merge different versions or conflicting files", () => {
  assert.throws(
    () => mergeManifests([{ name: "a", text: MAC_X64 }, { name: "b", text: MAC_ARM64.replace(/0\.2\.1-build\.42/g, "0.2.1-build.43") }]),
    /different versions/,
  );
  assert.throws(
    () => mergeManifests([{ name: "a", text: MAC_X64 }, { name: "b", text: MAC_X64.replace("ccc==", "zzz==") }]),
    /different sha512/,
  );
});

test("collect: copies artifacts, merges clashing manifests, renames spaces", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "merge-test-"));
  const job = (name, files) => {
    const dir = path.join(tmp, "in", name);
    mkdirSync(dir, { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(path.join(dir, f), text);
    return dir;
  };
  const dirs = [
    job("desktop-mac-arm64", {
      "latest-mac.yml": MAC_ARM64,
      "OpenBot-0.2.1-build.42-arm64-mac.zip": "z1",
      "OpenBot-0.2.1-build.42-arm64-mac.zip.blockmap": "b1",
      "OpenBot-0.2.1-build.42-arm64.dmg": "d1",
      "builder-debug.yml": "x: 1\n",
    }),
    job("desktop-mac-x64", {
      "latest-mac.yml": MAC_X64,
      "OpenBot-0.2.1-build.42-mac.zip": "z2",
      "OpenBot-0.2.1-build.42.dmg": "d2",
    }),
    job("desktop-linux-x64", {
      "latest-linux.yml": LINUX_X64,
      "OpenBot-0.2.1-build.42.AppImage": "a1",
      "openbot-desktop_0.2.1-build.42_amd64.deb": "deb1",
    }),
    job("desktop-linux-arm64", {
      "latest-linux-arm64.yml": LINUX_ARM64,
      "OpenBot-0.2.1-build.42-arm64.AppImage": "a2",
      "openbot-desktop_0.2.1-build.42_arm64.deb": "deb2",
    }),
    job("desktop-win-x64", {
      "latest.yml": WIN,
      "OpenBot Setup 0.2.1-build.42.exe": "exe",
      "OpenBot Setup 0.2.1-build.42.exe.blockmap": "bm",
    }),
    job("server", { "openbot-server-0.2.1-build.42.tar.gz": "tgz" }),
  ];
  const out = path.join(tmp, "out");
  const res = collect(dirs, out);
  assert.ok(res.files.includes("OpenBot-Setup-0.2.1-build.42.exe"));
  assert.ok(res.files.includes("OpenBot-Setup-0.2.1-build.42.exe.blockmap"));
  assert.ok(!res.files.includes("builder-debug.yml"));
  assert.deepEqual(Object.keys(res.manifests).sort(), ["latest-linux-arm64.yml", "latest-linux.yml", "latest-mac.yml", "latest.yml"]);
  assert.equal(res.manifests["latest-mac.yml"].sources.length, 2);
  assert.equal(parseManifest(readFileSync(path.join(out, "latest-mac.yml"), "utf8")).files.length, 4);
  assert.equal(readFileSync(path.join(out, "latest-linux.yml"), "utf8"), LINUX_X64);

  // A manifest pointing at a missing file fails.
  const bad = job("bad", { "latest.yml": WIN.replace(/OpenBot-Setup/g, "Missing-Setup") });
  assert.throws(() => collect([bad], path.join(tmp, "out2")), /not among the artifacts/);
  // Two different files with the same name fail.
  const clash1 = job("c1", { "same.zip": "one" });
  const clash2 = job("c2", { "same.zip": "two" });
  assert.throws(() => collect([clash1, clash2], path.join(tmp, "out3")), /two different files/);
});
