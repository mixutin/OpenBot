import assert from "node:assert/strict";
import { test } from "node:test";
import { computeVersion, parseSemver } from "../version.mjs";

const base = { sha: "0123456789abcdef0123456789abcdef01234567", packageVersion: "0.1.0", owner: "MixUtin" };

test("branch push on the default branch: build pre-release, edge", () => {
  const v = computeVersion({ ...base, refType: "branch", refName: "main", runNumber: 123, defaultBranch: "main" });
  assert.equal(v.version, "0.1.0-build.123");
  assert.equal(v.tag, "v0.1.0-build.123");
  assert.equal(v.prerelease, true);
  assert.equal(v.dockerChannel, "edge");
  assert.equal(v.shortSha, "0123456");
  assert.match(v.title, /main @ 0123456/);
  assert.equal(v.imageNamespace, "ghcr.io/mixutin");
  assert.ok(parseSemver(v.version), "version is valid SemVer");
});

test("branch push on another branch: pre-release without a Docker channel tag", () => {
  const v = computeVersion({ ...base, refType: "branch", refName: "feature/x", runNumber: "7", defaultBranch: "main" });
  assert.equal(v.version, "0.1.0-build.7");
  assert.equal(v.prerelease, true);
  assert.equal(v.dockerChannel, "");
});

test("builds sort above the newest full release", () => {
  const v = computeVersion({
    ...base,
    refType: "branch",
    refName: "main",
    runNumber: 9,
    existingTags: ["v0.1.0", "v0.1.0-build.3", "v0.2.0", "v0.1.5", "not-a-tag"],
  });
  assert.equal(v.version, "0.2.1-build.9");
  const higherPackage = computeVersion({ ...base, packageVersion: "0.3.0", refType: "branch", refName: "main", runNumber: 9, existingTags: ["v0.2.0"] });
  assert.equal(higherPackage.version, "0.3.0-build.9");
});

test("tag push: full release with latest", () => {
  const v = computeVersion({ ...base, refType: "tag", refName: "v0.1.0", runNumber: 5 });
  assert.equal(v.version, "0.1.0");
  assert.equal(v.tag, "v0.1.0");
  assert.equal(v.prerelease, false);
  assert.equal(v.dockerChannel, "latest");
  assert.equal(v.title, "OpenBot 0.1.0");
  assert.deepEqual(v.warnings, []);
});

test("tag push of an rc is a pre-release; version mismatch warns", () => {
  const v = computeVersion({ ...base, refType: "tag", refName: "v0.2.0-rc.1", runNumber: 5 });
  assert.equal(v.prerelease, true);
  assert.equal(v.dockerChannel, "");
  assert.equal(v.warnings.length, 1);
});

test("invalid tags and versions are rejected", () => {
  assert.throws(() => computeVersion({ ...base, refType: "tag", refName: "release-1" }), /not a release tag/);
  assert.throws(() => computeVersion({ ...base, refType: "tag", refName: "v1.2" }), /not a release tag/);
  assert.throws(() => computeVersion({ ...base, refType: "tag", refName: "v1.2.3+abc" }), /not a release tag/);
  assert.throws(() => computeVersion({ ...base, packageVersion: "x", refType: "branch", refName: "main", runNumber: 1 }), /SemVer/);
  assert.throws(() => computeVersion({ ...base, refType: "branch", refName: "main", runNumber: "" }), /run number/);
});
