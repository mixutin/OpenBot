# Releasing OpenBot

Every push builds a release automatically. You don't run release commands by
hand, except to tag a full release.

## How it works

1. **CI** (`.github/workflows/ci.yml`) runs on every push and pull request:
   Linux, Windows and macOS, each with Node 22 and 24. It runs `npm ci`,
   `npm run build`, `npm run typecheck`, `npm test`, the release-script tests,
   and a smoke test that starts the server in individual mode on a free port
   with a temporary data folder and calls `GET /api/bootstrap`
   (`scripts/release/smoke-server.mjs`). With Node 24 it also builds the
   portable server bundle and smoke-tests it through its own start script.
2. If every CI job passes and the event is a **push** to a branch or a `v*`
   tag, CI calls **Release** (`.github/workflows/release.yml`). Pull requests
   never release.
3. Release builds, in parallel:
   - **Desktop installers** on native runners:

     | Runner | Output |
     | --- | --- |
     | `windows-latest` | Windows x64 NSIS installer (`.exe` + `.blockmap`, `latest.yml`) |
     | `macos-latest` (Apple silicon) | macOS arm64 `.dmg` + `.zip` (`latest-mac.yml`) |
     | `macos-26-intel` | macOS x64 `.dmg` + `.zip` (`latest-mac.yml`) |
     | `ubuntu-24.04` | Linux x64 AppImage, `.deb`, `.tar.gz` (`latest-linux.yml`) |
     | `ubuntu-24.04-arm` | Linux arm64 AppImage, `.deb`, `.tar.gz` (`latest-linux-arm64.yml`) |

     Each job runs `npm run dist -w @openbot/desktop` with
     `-c.extraMetadata.version=<version>` and `-c.directories.output=release`.
   - **Server bundle** `openbot-server-<version>.tar.gz` and `.zip`
     (`scripts/release/bundle-server.mjs`): the built server, web app and shared
     package, production `node_modules`, and start scripts `openbot-server`
     (POSIX) and `openbot-server.cmd` (Windows). It is plain JavaScript, so one
     bundle runs on every OS and CPU with Node.js 22.13 or newer (24 LTS
     recommended). The bundle is smoke-tested before it is published.
   - **Docker images** for `linux/amd64` and `linux/arm64`, each built on a
     native runner and merged into one multi-arch tag:
     - `ghcr.io/mixutin/openbot-server` from `deploy/Dockerfile.server`
       (contains the server bundle; runs as the unprivileged `node` user,
       listens on 7420, keeps data in the `/data` volume, has a healthcheck on
       `/api/bootstrap`).
     - `ghcr.io/mixutin/openbot-agent-runtime` from `runtime/Dockerfile`.
4. **Publish** collects everything, merges the update manifests (see below),
   writes `SHA256SUMS.txt`, generates notes from the commit log since the
   previous release, and creates the GitHub Release with `gh release create`.
5. **Prune** deletes old automatic pre-releases and their tags so that at most
   20 remain. It only deletes pre-releases whose tag looks like
   `vX.Y.Z-build.N`. Full releases, drafts and hand-made pre-release tags such
   as `v1.0.0-rc.1` are never deleted.

A newer push to the same branch cancels a release run that is still going
for an older push. Runs for tags are never cancelled.

### Claude Code is not bundled

The Claude Code native binary from `@anthropic-ai/claude-agent-sdk-<platform>-<arch>`
is about 430 MB, so neither the installers, the server bundle nor the server
image include it. The desktop jobs delete those packages after `npm ci` and
fail the build if one ends up in the output
(`scripts/release/claude-binaries.mjs`). At runtime the server looks for Claude
Code in this order: `OPENBOT_CLAUDE_PATH`, a copy downloaded earlier into the
data folder, `claude` on `PATH`, and otherwise offers to download the matching
package from the npm registry on first use.

## Version scheme

| Push | Version and tag | Release type | Docker tags |
| --- | --- | --- | --- |
| Tag `v0.2.0` | `0.2.0`, tag `v0.2.0` | Full release, marked Latest | `0.2.0`, `latest` |
| Tag `v0.3.0-rc.1` | `0.3.0-rc.1` | Pre-release | `0.3.0-rc.1` |
| Push to the default branch | `0.2.1-build.123`, tag `v0.2.1-build.123` | Pre-release | `0.2.1-build.123`, `edge` |
| Push to any other branch | `0.2.1-build.124` | Pre-release | `0.2.1-build.124` |

- `123` is the CI workflow's run number, so build numbers only go up.
- The base (`0.2.1` above) is the version in `apps/server/package.json`. If a
  full release with the same or a higher version is already tagged, the base
  becomes that version with the patch number raised by one. This keeps every
  automatic build newer than the last full release, which the desktop
  auto-updater needs (`0.2.0 < 0.2.1-build.124`).
- The commit sha is not in the version, so tags stay valid SemVer. The release
  title shows it: `OpenBot 0.2.1-build.123 (main @ 1a2b3c4)`.
- Every build stamps its version into the app (`extraMetadata.version`) and
  the server bundle (`openbot --version`).

The logic is in `scripts/release/version.mjs`, and its tests are in
`scripts/release/test/`.

## Cutting a full release

1. Make sure the default branch is green and contains what you want to ship.
2. Set the version in the `package.json` files (`apps/server`, `apps/desktop`,
   `apps/web`, `packages/shared`) to the new version, for example `0.2.0`, and
   commit. If you skip this, the release still uses the tag's version, but CI
   prints a warning.
3. Tag and push:

   ```sh
   git tag v0.2.0
   git push --tags
   ```

4. CI runs, then Release publishes `v0.2.0` as the Latest release, and the
   Docker images get the `latest` tag.

To ship a release candidate first, tag `v0.2.0-rc.1`. It is published as a
pre-release, and prune never deletes it.

If a release run fails partway, re-run the failed jobs from the Actions tab.
The publish step adds to an existing release with the same tag and replaces
its files.

## Desktop auto-update and the merged manifests

electron-updater reads `latest.yml` (Windows), `latest-mac.yml` (macOS) and
`latest-linux.yml` / `latest-linux-arm64.yml` (Linux) from the GitHub Release.
The two macOS jobs both write a `latest-mac.yml`, so the publish job merges
them with `scripts/release/merge-update-manifests.mjs`. It joins their
`files[]` lists (electron-updater on Apple silicon picks the files with
`arm64` in the name, Intel Macs the others) and checks that every file a
manifest names was uploaded. It also turns spaces in file names into `-`, the
way electron-builder names files for GitHub.

The desktop app's electron-builder config needs a `publish: { provider: github }`
entry. Otherwise electron-builder writes no update manifests, and the desktop
job fails with a message that says so.

Pre-releases are built from every branch, so the app should only offer them
to people who choose a "beta" setting. electron-updater skips pre-releases
when `allowPrerelease` is false. Its default is false, except when the
installed version is itself a pre-release (for example `0.2.1-build.123`),
where it becomes true. So the desktop app should set
`autoUpdater.allowPrerelease` explicitly from the user's setting. Someone who
installs a pre-release and opts into betas gets the newest pre-release from
any branch.

## Signing (optional)

By default, builds are **unsigned**. CI sets `CSC_IDENTITY_AUTO_DISCOVERY=false`,
and macOS builds are ad-hoc signed (`-c.mac.identity=-`) so they still launch
on Apple silicon. Users see Windows SmartScreen ("More info", then "Run
anyway") and must open the app on macOS with right-click, then Open.
Auto-update on macOS requires a signed app.

To sign, add these repository secrets (Settings, Secrets and variables,
Actions). The release workflow uses them when they are present:

| Secret | Used for | Passed to electron-builder as |
| --- | --- | --- |
| `MAC_CERT` | Developer ID Application certificate, `.p12` as base64 (`base64 -i cert.p12`) | `CSC_LINK` (macOS jobs only) |
| `MAC_CERT_PASSWORD` | Password of that `.p12` | `CSC_KEY_PASSWORD` |
| `APPLE_ID` | Apple ID for notarization | `APPLE_ID` |
| `APPLE_APP_SPECIFIC_PASSWORD` | App-specific password for that Apple ID | `APPLE_APP_SPECIFIC_PASSWORD` |
| `APPLE_TEAM_ID` | Apple Developer team id | `APPLE_TEAM_ID` |
| `WIN_CERT` | Windows Authenticode certificate, `.pfx` as base64 | `WIN_CSC_LINK` (Windows job only) |
| `WIN_CERT_PASSWORD` | Password of that `.pfx` | `WIN_CSC_KEY_PASSWORD` |

When `MAC_CERT` is set, the macOS jobs sign with it, and with the three
`APPLE_*` secrets they also notarize. The Linux packages are not signed;
`SHA256SUMS.txt` in every release lets you check downloads:

```sh
sha256sum -c SHA256SUMS.txt --ignore-missing     # Linux
shasum -a 256 -c SHA256SUMS.txt --ignore-missing # macOS
```

## Docker images

```sh
docker pull ghcr.io/mixutin/openbot-server:latest   # newest full release
docker pull ghcr.io/mixutin/openbot-server:edge     # newest build of the default branch
docker pull ghcr.io/mixutin/openbot-server:0.2.0    # a specific version
```

The images are pushed with the workflow's `GITHUB_TOKEN`, so they appear under
the repository owner's packages. A fork publishes to its own owner's
namespace (`ghcr.io/<owner>/...`). The first time, you may need to make each
package public in its package settings.

To build the server image yourself from a checkout:
`docker build -f deploy/Dockerfile.server -t openbot-server .`

## NixOS

NixOS users don't use the installers or the AppImage. They install OpenBot
from the Nix flake in this repository (`nix/`, `flake.nix`) and update it by
updating the flake input and rebuilding. See [nixos.md](nixos.md).

## Running the release scripts locally

All scripts are in `scripts/release/` and use only Node built-ins:

```sh
npm ci && npm run build
node --test "scripts/release/test/*.test.mjs"          # unit tests
node scripts/release/smoke-server.mjs                   # start + /api/bootstrap + stop
node scripts/release/bundle-server.mjs --dry-run        # check the bundle inputs
node scripts/release/bundle-server.mjs --version 0.0.0-dev --out dist-release
node scripts/release/smoke-server.mjs --bundle dist-release/openbot-server-0.0.0-dev
```

| Script | Purpose |
| --- | --- |
| `version.mjs` | Computes version, tag, pre-release flag and Docker channel (writes `$GITHUB_OUTPUT`). |
| `smoke-server.mjs` | Starts the server (or a bundle) in individual mode and checks `/api/bootstrap`. |
| `bundle-server.mjs` | Builds the portable server bundle and its `.tar.gz` / `.zip`. |
| `claude-binaries.mjs` | `strip` removes Claude Code binary packages; `check` fails if a build output contains one. |
| `merge-update-manifests.mjs` | Collects desktop artifacts and merges same-named `latest*.yml` files. |
| `checksums.mjs` | Writes `SHA256SUMS.txt`. |
| `release-notes.mjs` | Writes release notes: downloads and commits since the previous release. |
| `prune-prereleases.mjs` | Deletes automatic pre-releases beyond the newest 20 (`--dry-run` to preview). |
