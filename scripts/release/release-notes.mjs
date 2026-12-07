#!/usr/bin/env node
// Writes the GitHub Release notes: what this build is, the downloads, and the
// commits since the previous release.
//
//   node scripts/release/release-notes.mjs --version 0.2.1-build.42 --tag v0.2.1-build.42 \
//     --sha <full sha> [--prerelease] [--branch main] [--repo owner/name] [--run-url URL] \
//     [--assets release-files] [--images ghcr.io/owner] [--out notes.md]
//
// Previous release: for a full release, the closest earlier full-release tag
// (vX.Y.Z) reachable from the commit; for a pre-release, the closest v* tag of
// any kind. Needs the git history (actions/checkout with fetch-depth: 0).
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isMain, repoRoot, runMain, UserError } from "./lib.mjs";

const MAX_COMMITS = 100;

function git(args) {
  return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
}

export function previousTag({ tag, sha, prerelease }) {
  const args = ["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*", "--exclude", tag];
  if (!prerelease) args.push("--exclude", "*-*");
  // Start from the parent so a tag on this very commit is not "previous".
  try {
    return git([...args, `${sha}^`]);
  } catch {
    return "";
  }
}

export function commitsSince(prev, sha) {
  const range = prev ? `${prev}..${sha}` : sha;
  let out = "";
  try {
    out = git(["log", "--no-merges", "--format=%h%x09%an%x09%s", range]);
  } catch {
    return [];
  }
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [short, author, ...subject] = l.split("\t");
      return { short, author, subject: subject.join("\t") };
    });
}

/** Groups release assets by platform for the downloads table. */
export function describeAssets(names) {
  const rows = [];
  const pick = (label, re) => {
    const files = names.filter((n) => re.test(n));
    if (files.length) rows.push([label, files]);
  };
  pick("Windows (x64) installer", /\.exe$/i);
  pick("macOS Apple silicon", /arm64.*\.(dmg|zip)$/i);
  pick("macOS Intel", /^(?!.*arm64).*(mac\.zip|\.dmg)$/i);
  pick("Linux x64", /^(?!.*(arm64|aarch64)).*\.(AppImage|deb)$|^(?!openbot-server)(?!.*(arm64|aarch64)).*\.tar\.gz$/i);
  pick("Linux arm64", /(arm64|aarch64).*\.(AppImage|deb|tar\.gz)$/i);
  pick("Server bundle (any OS, needs Node.js 22.13+)", /^openbot-server-.*\.(tar\.gz|zip)$/);
  pick("Checksums", /^SHA256SUMS\.txt$/);
  return rows;
}

export function renderNotes(o) {
  const lines = [];
  const shortSha = o.sha.slice(0, 7);
  const commitLink = o.repo ? `[\`${shortSha}\`](https://github.com/${o.repo}/commit/${o.sha})` : `\`${shortSha}\``;
  if (o.prerelease) {
    lines.push(
      `Automatic pre-release built from ${o.branch ? `\`${o.branch}\`` : "a push"} at ${commitLink}${o.runUrl ? ` ([build log](${o.runUrl}))` : ""}.`,
      "",
      "> [!WARNING]",
      "> Pre-releases are built on every push and are not tested beyond CI. Use a full release for anything important.",
      "",
    );
  } else {
    lines.push(`OpenBot ${o.version}, built from ${commitLink}${o.runUrl ? ` ([build log](${o.runUrl}))` : ""}.`, "");
  }

  const rows = describeAssets(o.assets ?? []);
  if (rows.length) {
    lines.push("## Downloads", "", "| Platform | Files |", "| --- | --- |");
    for (const [label, files] of rows) lines.push(`| ${label} | ${files.map((f) => `\`${f}\``).join("<br>")} |`);
    lines.push(
      "",
      "Installers are not code-signed unless noted: Windows shows a SmartScreen prompt (More info, Run anyway); on macOS right-click the app and choose Open.",
      "Claude Code is not bundled: OpenBot uses your installed `claude` or downloads it on first use.",
      "",
    );
  }
  if (o.images) {
    lines.push(
      "## Docker images",
      "",
      "```",
      `docker pull ${o.images}/openbot-server:${o.version}`,
      `docker pull ${o.images}/openbot-agent-runtime:${o.version}`,
      "```",
      "",
    );
  }

  lines.push(o.prev ? `## Changes since ${o.prev}` : "## Changes", "");
  if (o.commits.length === 0) lines.push("No changes.");
  for (const c of o.commits.slice(0, MAX_COMMITS)) {
    const link = o.repo ? `[${c.short}](https://github.com/${o.repo}/commit/${c.short})` : c.short;
    lines.push(`- ${c.subject} (${link}, ${c.author})`);
  }
  if (o.commits.length > MAX_COMMITS) lines.push(`- ...and ${o.commits.length - MAX_COMMITS} more`);
  if (o.prev && o.repo) lines.push("", `Full diff: https://github.com/${o.repo}/compare/${o.prev}...${o.sha}`);
  return `${lines.join("\n")}\n`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      version: { type: "string" },
      tag: { type: "string" },
      sha: { type: "string" },
      prerelease: { type: "boolean", default: false },
      branch: { type: "string", default: "" },
      repo: { type: "string", default: process.env.GITHUB_REPOSITORY ?? "" },
      "run-url": { type: "string", default: "" },
      assets: { type: "string" },
      images: { type: "string", default: "" },
      out: { type: "string" },
    },
  });
  for (const k of ["version", "tag"]) if (!values[k]) throw new UserError(`--${k} is required`);
  const sha = values.sha || git(["rev-parse", "HEAD"]);
  const prev = previousTag({ tag: values.tag, sha, prerelease: values.prerelease });
  const assets = values.assets && existsSync(values.assets) ? readdirSync(values.assets).sort() : [];
  const notes = renderNotes({
    version: values.version,
    sha,
    prerelease: values.prerelease,
    branch: values.branch,
    repo: values.repo,
    runUrl: values["run-url"],
    assets,
    images: values.images,
    prev,
    commits: commitsSince(prev, sha),
  });
  if (values.out) writeFileSync(values.out, notes);
  else process.stdout.write(notes);
}

if (isMain(import.meta.url)) runMain(main);
