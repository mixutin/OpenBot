#!/usr/bin/env node
// Collects desktop build artifacts from several CI jobs into one folder for the
// GitHub Release, merging electron-updater manifests that would clash.
//
// Each desktop job runs electron-builder for one OS/arch and writes its own
// update manifest: latest.yml (Windows), latest-mac.yml (macOS, same name for
// arm64 and x64!), latest-linux.yml (Linux x64), latest-linux-arm64.yml.
// electron-updater reads one manifest per platform and picks the file for its
// arch from the manifest's files[] (on macOS: names containing "arm64" are for
// Apple silicon). So manifests with the same name are merged by concatenating
// their files[] arrays.
//
//   node scripts/release/merge-update-manifests.mjs --out release-files <artifact-dir>...
//
// - Every file in each artifact dir (recursively) is copied into --out (flat).
// - Same-named non-manifest files must be identical, otherwise it fails.
// - Spaces in file names become "-" (what electron-builder writes into the
//   manifests for the GitHub provider, and what GitHub would do anyway).
// - Same-named manifests (*.yml with version + files) are merged; versions must match.
// - Every files[].url of every manifest must exist in --out.
//
// No dependencies: electron-builder writes these manifests with js-yaml in a
// fixed shape (top-level scalars plus a files: list of flat maps), and this
// script edits that text structurally instead of re-serialising it, so fields
// it does not know about (releaseNotes, blockMapSize, ...) are kept as they are.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isMain, listFiles, runMain, UserError } from "./lib.mjs";

/** electron-builder debug files that are not release assets. */
const IGNORED = new Set(["builder-debug.yml", "builder-effective-config.yaml"]);

/** Parses a YAML plain or quoted scalar as js-yaml writes it. */
export function parseScalar(raw) {
  const v = raw.trim();
  if (v.startsWith("'")) {
    if (!v.endsWith("'") || v.length < 2) throw new Error(`unterminated quoted value: ${v}`);
    return v.slice(1, -1).replace(/''/g, "'");
  }
  if (v.startsWith('"')) return JSON.parse(v);
  return v.replace(/\s+#.*$/, "");
}

function quote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/**
 * Splits a manifest into top-level blocks: [{ key, lines }].
 * A block is a "key:" line at column 0 plus the indented / "- " lines after it.
 */
export function parseManifest(text, name = "manifest") {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const blocks = [];
  for (const line of lines) {
    const top = /^([A-Za-z0-9_]+):(.*)$/.exec(line);
    if (top) {
      blocks.push({ key: top[1], lines: [line] });
    } else if (line.trim() === "" || line.startsWith("---")) {
      if (line.startsWith("---") && blocks.length) throw new Error(`${name}: multiple YAML documents are not supported`);
      if (blocks.length) blocks[blocks.length - 1].lines.push(line);
    } else if (/^[\s-]/.test(line) && blocks.length) {
      blocks[blocks.length - 1].lines.push(line);
    } else {
      throw new Error(`${name}: unexpected line: ${line}`);
    }
  }
  const get = (key) => blocks.find((b) => b.key === key);
  const scalar = (key) => {
    const b = get(key);
    if (!b) return undefined;
    const rest = b.lines[0].slice(key.length + 1);
    return rest.trim() === "" ? undefined : parseScalar(rest);
  };
  const filesBlock = get("files");
  if (!filesBlock || scalar("version") === undefined) return null; // not an update manifest
  return { blocks, version: scalar("version"), releaseDate: scalar("releaseDate"), files: parseFiles(filesBlock, name) };
}

/** Parses the files: block into items { url, sha512, lines (relative indent) }. */
function parseFiles(block, name) {
  const body = block.lines.slice(1).filter((l) => l.trim() !== "");
  if (block.lines[0].trim() !== "files:") throw new Error(`${name}: "files" must be a list`);
  const items = [];
  let indent = null;
  for (const line of body) {
    const m = /^(\s*)- (.*)$/.exec(line);
    if (m && (indent === null || m[1].length === indent)) {
      indent = m[1].length;
      items.push({ first: m[2], rest: [] });
    } else if (items.length && line.length - line.trimStart().length > indent) {
      items[items.length - 1].rest.push(line.slice(indent + 2));
    } else {
      throw new Error(`${name}: cannot parse files entry line: ${line}`);
    }
  }
  return items.map((it) => {
    const fields = {};
    for (const l of [it.first, ...it.rest]) {
      const f = /^([A-Za-z0-9_]+):(.*)$/.exec(l);
      if (f && f[2].trim() !== "") fields[f[1]] = parseScalar(f[2]);
    }
    if (!fields.url) throw new Error(`${name}: files entry without url`);
    return { url: fields.url, sha512: fields.sha512, lines: [it.first, ...it.rest] };
  });
}

function renderFiles(items) {
  const out = ["files:"];
  for (const it of items) {
    out.push(`  - ${it.lines[0]}`);
    for (const l of it.lines.slice(1)) out.push(`    ${l}`);
  }
  return out;
}

/**
 * Merges same-named manifests. The primary manifest (first one whose files are
 * not arm64, i.e. x64) provides the other top-level fields, so the legacy
 * path/sha512 fields keep pointing at an x64 file.
 */
export function mergeManifests(entries) {
  if (entries.length === 0) throw new Error("nothing to merge");
  const parsed = entries.map(({ name, text }) => {
    const m = parseManifest(text, name);
    if (!m) throw new Error(`${name} is not an electron-updater manifest`);
    return { name, ...m };
  });
  if (parsed.length === 1) return entries[0].text.endsWith("\n") ? entries[0].text : `${entries[0].text}\n`;

  const versions = new Set(parsed.map((p) => p.version));
  if (versions.size !== 1) {
    throw new Error(`cannot merge ${parsed.map((p) => p.name).join(", ")}: different versions ${[...versions].join(", ")}`);
  }
  const isArm = (p) => p.files.length > 0 && p.files.every((f) => /arm64|aarch64/.test(f.url));
  const primary = parsed.find((p) => !isArm(p)) ?? parsed[0];
  const ordered = [primary, ...parsed.filter((p) => p !== primary)];

  const files = [];
  const byUrl = new Map();
  for (const p of ordered) {
    for (const f of p.files) {
      const prev = byUrl.get(f.url);
      if (prev) {
        if (prev.sha512 !== f.sha512) throw new Error(`${f.url} appears in two manifests with different sha512`);
        continue;
      }
      byUrl.set(f.url, f);
      files.push(f);
    }
  }
  const dates = parsed.map((p) => p.releaseDate).filter(Boolean).sort();
  const out = [];
  for (const b of primary.blocks) {
    if (b.key === "files") out.push(...renderFiles(files));
    else if (b.key === "releaseDate" && dates.length) out.push(`releaseDate: ${quote(dates[dates.length - 1])}`);
    else {
      // Keep the block verbatim (blank lines inside a releaseNotes block scalar
      // are content); only drop blank lines at its end.
      const lines = b.lines.slice();
      while (lines.length > 1 && lines[lines.length - 1].trim() === "") lines.pop();
      out.push(...lines);
    }
  }
  return `${out.join("\n")}\n`;
}

export function safeName(name) {
  return name.replace(/ /g, "-");
}

function sha256(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function isManifestName(name) {
  return name.endsWith(".yml") && !IGNORED.has(name);
}

/**
 * Copies artifacts from `inputs` into `outDir`, merging manifests.
 * Returns { files: [...names], manifests: { name: [sources] } }.
 */
export function collect(inputs, outDir) {
  mkdirSync(outDir, { recursive: true });
  const copied = new Map(); // name -> source path
  const manifests = new Map(); // name -> [{ name, source, text }]
  for (const input of inputs) {
    const root = path.resolve(input);
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new UserError(`not a directory: ${input}`);
    for (const rel of listFiles(root)) {
      const base = path.basename(rel);
      if (IGNORED.has(base)) continue;
      const source = path.join(root, rel);
      const name = safeName(base);
      if (!/^[0-9A-Za-z._-]+$/.test(name)) {
        throw new UserError(`${rel}: GitHub would rename this asset; use only letters, digits, ".", "_" and "-" in artifact names`);
      }
      if (isManifestName(name)) {
        const text = readFileSync(source, "utf8");
        let m;
        try {
          m = parseManifest(text, rel);
        } catch (err) {
          throw new UserError(err.message);
        }
        if (m) {
          if (!manifests.has(name)) manifests.set(name, []);
          manifests.get(name).push({ name: path.join(input, rel), source, text });
          continue;
        }
      }
      const prev = copied.get(name);
      if (prev) {
        if (sha256(prev) !== sha256(source)) throw new UserError(`two different files are both named ${name}:\n  ${prev}\n  ${source}`);
        continue;
      }
      copyFileSync(source, path.join(outDir, name));
      copied.set(name, source);
    }
  }

  const summary = {};
  for (const [name, entries] of manifests) {
    let merged;
    try {
      merged = mergeManifests(entries);
    } catch (err) {
      throw new UserError(err.message);
    }
    const m = parseManifest(merged, name);
    const missing = m.files.map((f) => f.url).filter((url) => !copied.has(url));
    if (missing.length) {
      throw new UserError(`${name} refers to files that are not among the artifacts: ${missing.join(", ")}`);
    }
    writeFileSync(path.join(outDir, name), merged);
    summary[name] = { sources: entries.map((e) => e.name), files: m.files.map((f) => f.url) };
  }
  return { files: [...copied.keys(), ...manifests.keys()].sort(), manifests: summary };
}

async function main() {
  const { values, positionals } = parseArgs({ options: { out: { type: "string" } }, allowPositionals: true });
  if (!values.out || positionals.length === 0) {
    throw new UserError("usage: merge-update-manifests.mjs --out <dir> <artifact-dir>...");
  }
  const result = collect(positionals, values.out);
  for (const [name, info] of Object.entries(result.manifests)) {
    console.log(`${name}: ${info.sources.length > 1 ? `merged from ${info.sources.join(" + ")}` : `from ${info.sources[0]}`}`);
    for (const f of info.files) console.log(`  - ${f}`);
  }
  console.log(`${result.files.length} files in ${values.out}`);
}

if (isMain(import.meta.url)) runMain(main);
