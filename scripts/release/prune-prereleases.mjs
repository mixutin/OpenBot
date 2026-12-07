#!/usr/bin/env node
// Deletes old automatic pre-releases (and their tags), keeping the newest N.
// Only releases that are marked pre-release AND whose tag looks like an
// automatic build (vX.Y.Z-build.N) are touched. Full releases, drafts and
// hand-made pre-releases such as v1.0.0-rc.1 are never deleted.
//
//   node scripts/release/prune-prereleases.mjs [--keep 20] [--repo owner/name] [--dry-run]
//   node scripts/release/prune-prereleases.mjs --input releases.json --dry-run   # offline test
//
// Uses the GitHub CLI (`gh api`), authenticated by GH_TOKEN / GITHUB_TOKEN.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { isMain, runMain, UserError } from "./lib.mjs";

export const AUTO_BUILD_TAG = /^v\d+\.\d+\.\d+-build\.\d+$/;

/**
 * @param {{id:number|string, tag_name:string, prerelease:boolean, draft:boolean, created_at:string}[]} releases
 * @returns the releases to delete, oldest last
 */
export function selectForDeletion(releases, keep) {
  if (!Number.isInteger(keep) || keep < 0) throw new UserError(`--keep must be a non-negative integer, got ${keep}`);
  const auto = releases
    .filter((r) => r.prerelease === true && r.draft !== true && AUTO_BUILD_TAG.test(r.tag_name))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
  return auto.slice(keep);
}

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
}

function listReleases(repo) {
  const out = gh([
    "api",
    "--paginate",
    `repos/${repo}/releases?per_page=100`,
    "--jq",
    ".[] | [.id, .tag_name, .prerelease, .draft, .created_at] | @tsv",
  ]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [id, tag_name, prerelease, draft, created_at] = line.split("\t");
      return { id, tag_name, prerelease: prerelease === "true", draft: draft === "true", created_at };
    });
}

async function main() {
  const { values } = parseArgs({
    options: {
      keep: { type: "string", default: "20" },
      repo: { type: "string", default: process.env.GITHUB_REPOSITORY ?? "" },
      input: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const keep = Number(values.keep);
  let releases;
  if (values.input) {
    releases = JSON.parse(readFileSync(values.input, "utf8"));
  } else {
    if (!values.repo) throw new UserError("--repo owner/name (or GITHUB_REPOSITORY) is required");
    releases = listReleases(values.repo);
  }
  const doomed = selectForDeletion(releases, keep);
  const total = releases.filter((r) => r.prerelease && AUTO_BUILD_TAG.test(r.tag_name)).length;
  console.log(`${total} automatic pre-releases, keeping ${Math.min(total, keep)}, deleting ${doomed.length}`);
  for (const r of doomed) {
    if (values["dry-run"] || values.input) {
      console.log(`would delete ${r.tag_name} (release ${r.id}, ${r.created_at})`);
      continue;
    }
    console.log(`deleting ${r.tag_name} (release ${r.id}, ${r.created_at})`);
    gh(["api", "-X", "DELETE", `repos/${values.repo}/releases/${r.id}`]);
    try {
      gh(["api", "-X", "DELETE", `repos/${values.repo}/git/refs/tags/${r.tag_name}`]);
    } catch {
      console.log(`  tag ${r.tag_name} was already gone`);
    }
  }
}

if (isMain(import.meta.url)) runMain(main);
