#!/usr/bin/env node
// Computes the version, git tag and release kind for a release build.
//
//   tag push vX.Y.Z           -> version X.Y.Z, full release, Docker tag "latest"
//   tag push vX.Y.Z-rc.1      -> version X.Y.Z-rc.1, pre-release
//   any other push            -> version <base>-build.<run number>, pre-release,
//                                Docker tag "edge" when the push is to the default branch
//
// <base> is the package version (apps/server/package.json). If a full release
// with the same or a higher version is already tagged, <base> becomes that
// version with the patch number raised by one, so automatic builds always sort
// above the last full release (0.2.0 < 0.2.1-build.7) and auto-update works.
//
// The commit sha is not part of the version (it would make the tag invalid
// SemVer for some tools); it goes into the release title and notes.
//
// Usage (GitHub Actions sets the env vars):
//   node scripts/release/version.mjs            # prints JSON, writes $GITHUB_OUTPUT
// Env: GITHUB_REF_TYPE, GITHUB_REF_NAME, GITHUB_RUN_NUMBER, GITHUB_SHA,
//      GITHUB_REPOSITORY_OWNER, DEFAULT_BRANCH (from github.event.repository.default_branch).
import { execFileSync } from "node:child_process";
import path from "node:path";
import { isMain, readJson, repoRoot, runMain, UserError, writeGithubOutputs } from "./lib.mjs";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;

/** Parses X.Y.Z[-pre] (no build metadata). Returns null when invalid. */
export function parseSemver(v) {
  const m = SEMVER.exec(v);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? "" };
}

function compareCore(a, b) {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/**
 * @param {object} p
 * @param {"branch"|"tag"} p.refType
 * @param {string} p.refName       branch or tag name
 * @param {string|number} p.runNumber
 * @param {string} p.sha
 * @param {string} [p.defaultBranch]
 * @param {string} p.packageVersion
 * @param {string[]} [p.existingTags] git tags in the repository
 * @param {string} [p.owner]       repository owner, for the image namespace
 */
export function computeVersion(p) {
  const shortSha = (p.sha || "").slice(0, 7) || "unknown";
  const owner = (p.owner || "mixutin").toLowerCase();
  const imageNamespace = `ghcr.io/${owner}`;
  const warnings = [];

  if (p.refType === "tag") {
    const m = /^v(.+)$/.exec(p.refName);
    const parsed = m && parseSemver(m[1]);
    if (!parsed) {
      throw new UserError(
        `tag "${p.refName}" is not a release tag. Release tags look like v1.2.3 or v1.2.3-rc.1 (SemVer, no build metadata).`,
      );
    }
    const version = m[1];
    const prerelease = parsed.pre !== "";
    const pkg = parseSemver(p.packageVersion);
    if (pkg && compareCore(pkg, parsed) !== 0) {
      warnings.push(
        `tag ${p.refName} differs from the package version ${p.packageVersion}; the build uses ${version}. Bump package.json versions to match.`,
      );
    }
    return {
      version,
      tag: p.refName,
      prerelease,
      isTag: true,
      shortSha,
      branch: "",
      dockerChannel: prerelease ? "" : "latest",
      title: `OpenBot ${version}`,
      imageNamespace,
      warnings,
    };
  }

  const pkg = parseSemver(p.packageVersion);
  if (!pkg) throw new UserError(`package version "${p.packageVersion}" is not valid SemVer.`);
  const runNumber = String(p.runNumber ?? "");
  if (!/^\d+$/.test(runNumber)) throw new UserError(`run number "${runNumber}" must be a positive integer.`);

  let base = { major: pkg.major, minor: pkg.minor, patch: pkg.patch };
  for (const tag of p.existingTags ?? []) {
    const t = /^v(\d+\.\d+\.\d+)$/.exec(tag.trim());
    const released = t && parseSemver(t[1]);
    if (released && compareCore(released, base) >= 0) {
      base = { major: released.major, minor: released.minor, patch: released.patch + 1 };
    }
  }
  const version = `${base.major}.${base.minor}.${base.patch}-build.${runNumber}`;
  const branch = p.refName || "";
  const onDefault = Boolean(p.defaultBranch) && branch === p.defaultBranch;
  return {
    version,
    tag: `v${version}`,
    prerelease: true,
    isTag: false,
    shortSha,
    branch,
    dockerChannel: onDefault ? "edge" : "",
    title: `OpenBot ${version} (${branch || "detached"} @ ${shortSha})`,
    imageNamespace,
    warnings,
  };
}

function gitTags() {
  try {
    return execFileSync("git", ["tag", "--list", "v*"], { cwd: repoRoot, encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
  } catch {
    return [];
  }
}

async function main() {
  const env = process.env;
  const packageVersion = readJson(path.join(repoRoot, "apps", "server", "package.json")).version;
  const result = computeVersion({
    refType: env.GITHUB_REF_TYPE === "tag" ? "tag" : "branch",
    refName: env.GITHUB_REF_NAME ?? "",
    runNumber: env.GITHUB_RUN_NUMBER ?? "0",
    sha: env.GITHUB_SHA ?? "",
    defaultBranch: env.DEFAULT_BRANCH ?? "",
    packageVersion,
    existingTags: gitTags(),
    owner: env.GITHUB_REPOSITORY_OWNER,
  });
  for (const w of result.warnings) console.log(env.GITHUB_ACTIONS ? `::warning::${w}` : `warning: ${w}`);
  writeGithubOutputs({
    version: result.version,
    tag: result.tag,
    prerelease: result.prerelease,
    is_tag: result.isTag,
    short_sha: result.shortSha,
    branch: result.branch,
    docker_channel: result.dockerChannel,
    title: result.title,
    image_namespace: result.imageNamespace,
  });
  console.log(JSON.stringify(result, null, 2));
}

if (isMain(import.meta.url)) runMain(main);
