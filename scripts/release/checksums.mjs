#!/usr/bin/env node
// Writes SHA256SUMS.txt for every file in a folder, in the format
// `sha256sum -c SHA256SUMS.txt` (Linux) and `shasum -a 256 -c` (macOS) check.
// On Windows: `Get-FileHash -Algorithm SHA256 <file>` and compare by hand.
//
//   node scripts/release/checksums.mjs <dir> [--output SHA256SUMS.txt]
import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { isMain, runMain, sha256File, UserError } from "./lib.mjs";

export async function writeChecksums(dir, output = "SHA256SUMS.txt") {
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name !== output)
    .map((e) => e.name)
    .sort();
  if (names.length === 0) throw new UserError(`no files in ${dir}`);
  const lines = [];
  for (const name of names) lines.push(`${await sha256File(path.join(dir, name))}  ${name}`);
  const text = `${lines.join("\n")}\n`;
  writeFileSync(path.join(dir, output), text);
  return text;
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { output: { type: "string", default: "SHA256SUMS.txt" } },
    allowPositionals: true,
  });
  if (positionals.length !== 1) throw new UserError("usage: checksums.mjs <dir> [--output SHA256SUMS.txt]");
  const text = await writeChecksums(positionals[0], values.output);
  process.stdout.write(text);
}

if (isMain(import.meta.url)) runMain(main);
