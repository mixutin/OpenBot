# Research: local-mode

_Collected 2026-12-07 by research agents. Verify prices before relying on them._

## Recommendation

Recommended architecture for individual mode, checked as far as this sandbox allowed:

(1) Run the OpenBot server in an Electron utilityProcess (utilityProcess.fork of the bundled server entry, after app 'ready'). Avoid the main process: DatabaseSync and better-sqlite3 are synchronous, so heavy queries and agent orchestration would freeze the UI. Avoid child_process plus ELECTRON_RUN_AS_NODE: it only works if the runAsNode fuse stays on, and turning that fuse off is a standard hardening step. Use built-in node:sqlite (DatabaseSync) for SQLite and drop better-sqlite3 and libsql. I tested this here: Electron 45.6.1 (npm 'latest' on 2026-12-03) bundles Node 24.23.0 and SQLite 3.54.1. require('node:sqlite') worked in the main process, in a utilityProcess, and under ELECTRON_RUN_AS_NODE, with no flag and no ExperimentalWarning. Node docs mark node:sqlite 'Stability 1.2 - Release candidate' from v24.15.0 and v25.7.0. In plain Node 22.13+ it works without a flag but prints an ExperimentalWarning (seen on 22.23.5). So keep engines >=22.13, recommend Node 24 LTS for the VPS server, and hide the warning with --disable-warning=ExperimentalWarning. In code, prefer the name DatabaseSync: Node 26 renames the class to Database and keeps DatabaseSync as a deprecated alias (DEP0210), and Node 24 only has DatabaseSync. With no native modules, electron-rebuild and prebuilds are no longer needed and the same server code runs in Electron and on the VPS.

(2) Agent SDK: let npm install the platform package. Unpack it from asar with asarUnpack: ["node_modules/@anthropic-ai/claude-agent-sdk-*/**"]. Always pass pathToClaudeCodeExecutable, resolved and rewritten from app.asar to app.asar.unpacked. The SDK finds the binary by resolving '@anthropic-ai/claude-agent-sdk-<platform>-<arch>[-musl]/claude[.exe]' and then spawns it. Inside asar that path resolves and appears to exist, but spawn cannot run it (Electron: 'only execFile is supported to execute binaries inside ASAR archive'). The binary is about 428 MB (linux-x64, SDK 0.3.337, measured here). So: no macOS universal build, exclude the musl variants on glibc builds, and offer 'use my installed claude CLI' as a lighter option.

(3) electron-builder 26.x (latest 26.18.0) and electron-updater 6.8.x. Targets: nsis x64 (assisted installer, per-user) on Windows; separate dmg+zip builds for arm64 and x64 on macOS (zip is required for mac auto-update); AppImage and deb on Linux. Publish to GitHub Releases with provider 'github'. Build in a GitHub Actions matrix on native runners: ubuntu-24.04, ubuntu-24.04-arm, windows-latest, macos-26 (arm64), macos-26-intel or macos-15-intel (x64). Watch for update-manifest clashes: two jobs that each write latest-mac.yml or latest.yml overwrite each other (see implementation notes). Without signing, Windows shows SmartScreen and macOS needs 'Open Anyway', and macOS auto-update will not work. Plan for an Apple Developer ID and notarization before promoting auto-update on macOS.

(4) Isolation without Docker: turn on Claude Code's built-in sandbox through the SDK option sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: {...}, network: { allowedDomains: [...] } }, with a separate working directory per agent. It uses Seatbelt on macOS (nothing to install) and bubblewrap plus socat on Linux and WSL2. On native Windows it is not available: Claude Code runs commands unsandboxed there, and with failIfUnavailable set it exits at startup. The sandbox only covers shell commands (Bash, PowerShell, Monitor). Read, Edit, Write, WebFetch, hooks and MCP servers are not covered, so add permission rules too (for example deny Read(~/.ssh/**)). Native Windows needs one of three things: WSL2, container mode, or a 'restricted' agent profile with Bash and PowerShell disallowed. Probe for Docker or Podman with the CLIs ('docker version --format {{.Server.Version}}', 'podman info --format json', 'podman machine list --format json'), each with a timeout. When an engine answers, offer container mode with a virtual desktop. Note in the UI that Docker Desktop needs a paid subscription at companies with 250 or more employees or more than $10M revenue. Podman and Podman Desktop are free.

(5) Local server security: listen on 127.0.0.1 with port 0 (the OS picks a free port). Generate a 32-byte crypto.randomBytes token on every launch. Pass it to the utilityProcess over the message port or env. Hand it to the renderer through preload/contextBridge or an HttpOnly SameSite=Strict cookie set with session.cookies.set, never in the URL. Require it on every HTTP request and on the WebSocket handshake. Reject requests whose Host is not exactly 127.0.0.1:PORT or localhost:PORT (blocks DNS rebinding), and reject WebSocket upgrades and state-changing requests whose Origin is not the app origin (blocks CSRF and cross-site WebSocket hijacking). Send no CORS headers. Lock the BrowserWindow to that origin (contextIsolation, sandbox, will-navigate and setWindowOpenHandler guards). Turn off the runAsNode and nodeOptions fuses. Enterprise mode keeps its normal TLS plus user login and adds none of these localhost-only shortcuts.

## Options

### Server in an Electron utilityProcess + node:sqlite (recommended)

**How it works:** main.ts: after app.whenReady(), utilityProcess.fork(path.join(__dirname,'server/index.js'), [], { serviceName: 'OpenBot Server', stdio: 'pipe', env: { ...process.env, OPENBOT_MODE: 'individual', OPENBOT_DATA_DIR: app.getPath('userData'), OPENBOT_TOKEN: token } }). The server listens on 127.0.0.1:0 and sends { port } back through process.parentPort.postMessage. Main then loads http://127.0.0.1:PORT/ in a BrowserWindow. The SDK inside the utility process spawns the unpacked claude binary with child_process.

**Costs:** Free (Electron MIT, Node built-in SQLite). The installer carries Electron (about 100 MB) plus the Claude binary (about 428 MB uncompressed on linux-x64).

**Pros:** Crashes stay out of the UI process and the UI cannot freeze. No native modules, so no electron-rebuild or prebuilds. The server code is identical in Electron and on the VPS. Works with the runAsNode fuse turned off. Tested here in Electron 45.6.1 (Node 24.23.0, SQLite 3.54.1).

**Cons:** node:sqlite is still 'Release candidate' (1.2), not Stable. The API could change (Node 26 renames DatabaseSync to Database and keeps an alias). Node 22 prints an ExperimentalWarning. utilityProcess is Electron-only, so dev mode needs a plain-Node entry as well.

### Server in the Electron main process

**How it works:** Import the Fastify server directly in main.ts and call listen().

**Costs:** Free

**Pros:** Simplest wiring: no IPC and one process.

**Cons:** Synchronous SQLite and CPU work block the main thread, which freezes windows and the tray. A server crash takes the whole app down. Not recommended.

### child_process.fork with ELECTRON_RUN_AS_NODE

**How it works:** spawn(process.execPath, [serverEntry], { env: { ELECTRON_RUN_AS_NODE: '1' } }). Electron then behaves as plain Node 24.23.

**Costs:** Free

**Pros:** A completely ordinary Node process. Behaves the same as the VPS server.

**Cons:** Needs the runAsNode fuse left on. Electron's fuse docs recommend utilityProcess instead, and the env var is a known way to run arbitrary code under the signed app's identity (for example macOS TCC grants). On macOS the extra process can show in the Dock unless handled.

### better-sqlite3 or libsql instead of node:sqlite

**How it works:** better-sqlite3 13.2.0 is a native addon and needs @electron/rebuild (4.2.1) or Electron-ABI prebuilds for every OS and arch. @libsql/client 0.18.0 ships platform-specific native packages.

**Costs:** Free (MIT)

**Pros:** Mature and Stable APIs. better-sqlite3 is fast and has extensive documentation.

**Cons:** Native ABI mismatch between Electron and plain Node is a common source of crashes. Packaging and rebuilds have to run per platform. More moving parts in CI. Only worth it if node:sqlite turns out to lack something you need.

### Agent isolation: Claude Code built-in sandbox (default for individual mode)

**How it works:** Pass the SDK option sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, filesystem: { allowWrite: [agentDir], denyRead: ['~/'], allowRead: [agentDir] }, network: { allowedDomains: [...] } }. Also pass cwd: agentDir, plus permission deny rules for Read/Edit outside the workspace. On Linux, check for bwrap and socat on the PATH at startup and show install hints (apt-get install bubblewrap socat).

**Costs:** Free

**Pros:** No Docker. Seatbelt is built into macOS. Lightweight per-agent filesystem and network limits.

**Cons:** Not available on native Windows (commands run unsandboxed there; failIfUnavailable makes Claude Code exit). Only shell commands are sandboxed, not the Read/Edit/WebFetch tools, MCP servers or hooks. Docker and rootless Podman do not work inside it. On Linux, sandboxed commands cannot reach host localhost servers. No virtual desktop for computer use.

### Agent isolation: container mode with a virtual desktop (optional, when an engine is found)

**How it works:** Detect an engine: 'docker version --format {{.Server.Version}}' (respects docker contexts and DOCKER_HOST); fall back to 'podman info --format json'. On macOS and Windows, 'podman machine list --format json' shows whether a VM is running. Known sockets: /var/run/docker.sock, $XDG_RUNTIME_DIR/docker.sock (rootless), ~/.docker/desktop/docker.sock (Docker Desktop on Linux), ~/.docker/run/docker.sock (macOS), \\.\pipe\docker_engine (Windows), $XDG_RUNTIME_DIR/podman/podman.sock (needs 'systemctl --user enable --now podman.socket'). If one answers, run each agent in your runtime image with Xvfb/VNC and noVNC.

**Costs:** Docker Desktop: free for personal use, education, non-commercial open source and companies with under 250 employees and under $10M revenue; a paid subscription otherwise (check docker.com/pricing for current per-seat prices). Docker Engine on Linux and Podman/Podman Desktop are free (Apache 2.0).

**Pros:** Strong isolation that covers every tool. The same runtime image as enterprise mode. Allows a virtual desktop for computer use. Works on Windows through WSL2-based engines.

**Cons:** Users install a large extra dependency. Docker Desktop licensing matters when used internally at a larger company. VM startup and disk use on macOS and Windows.

## Implementation notes

VERSIONS (checked 2026-12-07 with npm view and local tests):
- electron latest 45.6.1 (published 2026-12-03). alpha is 46.0.0-alpha.16.
- Inside Electron 45.6.1 (ELECTRON_RUN_AS_NODE): process.versions.node 24.23.0, chrome 156.0.8078.129, V8 15.6.75, SQLite 3.54.1.
- Electron 45.0.0 announcement (via search): Chromium 156.0.8078.48, V8 15.6, Node v24.22.0.
- electron-builder 26.18.0 (next 27.0.0-alpha.17), electron-updater 6.8.11, better-sqlite3 13.2.0, @libsql/client 0.18.0, @electron/rebuild 4.2.1.
- Agent SDK installed in the repo: @anthropic-ai/claude-agent-sdk 0.3.337. optionalDependencies: -linux-x64, -linux-arm64, -linux-x64-musl, -linux-arm64-musl, -darwin-x64, -darwin-arm64, -win32-x64, -win32-arm64 (each pinned to the same version). Each package holds a single 'claude' file ('claude.exe' on Windows). linux-x64/claude is a 428,306,920-byte glibc ELF. The package.json has os/cpu/libc fields.

TESTED HERE (Electron 45.6.1, Linux): require('node:sqlite').DatabaseSync worked in (a) the main process, (b) a utilityProcess.fork child, (c) ELECTRON_RUN_AS_NODE=1. No ExperimentalWarning in any of them. Plain Node 22.23.5 prints 'ExperimentalWarning: SQLite is an experimental feature'. Node v24 docs (v24.23.0): 'Stability: 1.2 - Release candidate', history 'v24.15.0 SQLite is now a release candidate', flag removed in v23.4.0/v22.13.0, module-level sqlite.backup(sourceDb, path, {rate, progress}) available since v23.8.0, constructor option timeout (busy timeout) since v24.0.0/v22.16.0. Node v26.14.0 docs: RC since v25.7.0, class renamed to Database, DatabaseSync is a deprecated alias (DEP0210). Tip: enable WAL with db.exec('PRAGMA journal_mode=WAL') and set timeout: 5000.

SDK BINARY RESOLUTION (from sdk.mjs): it tries `${'@anthropic-ai/claude-agent-sdk'}-linux-${arch}[-musl]` or `-${platform}-${arch}`, then '/claude' + ('.exe' on win32), resolves it, checks that it exists, and spawns it. The SDK has no app.asar handling (grep found none). Electron's asar docs: 'only execFile is supported to execute binaries inside ASAR archive'. Resolve the path yourself:
```js
import { createRequire } from 'node:module';
const req = createRequire(import.meta.url);
const exe = process.platform === 'win32' ? 'claude.exe' : 'claude';
const musl = process.platform === 'linux' && !process.report.getReport().header.glibcVersionRuntime;
const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}${musl ? '-musl' : ''}`;
const claudePath = req.resolve(`${pkg}/${exe}`).replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
query({ prompt, options: { pathToClaudeCodeExecutable: claudePath, cwd: agentDir, sandbox: {...} } });
```
Also allow an override such as OPENBOT_CLAUDE_PATH or 'use the claude on my PATH'. The SDK README (bun --compile section) says cross-platform packaging needs `npm install @anthropic-ai/claude-agent-sdk-<other> --force`.

ELECTRON-BUILDER (fields confirmed in app-builder-lib/scheme.json, v26.18.0):
```yaml
appId: org.openbot.desktop
productName: OpenBot
asar: true
asarUnpack:
  - "node_modules/@anthropic-ai/claude-agent-sdk-*/**"
files:
  - dist/**
  - node_modules/**
  - "!node_modules/@anthropic-ai/claude-agent-sdk-linux-*-musl/**"
electronFuses: { runAsNode: false, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false, onlyLoadAppFromAsar: true, enableEmbeddedAsarIntegrityValidation: true, enableCookieEncryption: true }
win: { target: [{ target: nsis, arch: [x64] }] }
nsis: { oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true }
mac: { target: [{ target: dmg, arch: [arm64, x64] }, { target: zip, arch: [arm64, x64] }], category: public.app-category.productivity, hardenedRuntime: true, entitlements: build/entitlements.mac.plist, entitlementsInherit: build/entitlements.mac.plist }
linux: { target: [AppImage, deb], category: Office, maintainer: "OpenBot" }
publish: { provider: github, owner: <org>, repo: OpenBot, releaseType: draft }
```
Schema notes:
- asar: 'Node modules, that must be unpacked, will be detected automatically'. That covers .node addons. The Claude binary is a plain executable, so list it in asarUnpack.
- mac.target: 'Squirrel.Mac auto update mechanism requires both dmg and zip'.
- mac.notarize needs APPLE_API_KEY/APPLE_API_KEY_ID/APPLE_API_ISSUER or APPLE_ID/APPLE_APP_SPECIFIC_PASSWORD/APPLE_TEAM_ID. Signing certificate via CSC_LINK/CSC_KEY_PASSWORD.
- Ad-hoc signing: identity '-' with hardenedRuntime false (the schema warns that hardened runtime plus ad-hoc rejects Electron frameworks).
- Universal builds need mergeASARs plus singleArchFiles for the per-arch Claude package and would carry two 400+ MB binaries. Do not use universal.
- A Bun-compiled claude under hardened runtime probably needs com.apple.security.cs.allow-jit and allow-unsigned-executable-memory entitlements. Verify on a Mac.
- electron-updater 6.8.11 includes NsisUpdater, MacUpdater, AppImageUpdater, DebUpdater, RpmUpdater and PacmanUpdater.
- Usage: import { autoUpdater } from 'electron-updater'; autoUpdater.checkForUpdatesAndNotify(). Disable it in enterprise builds where IT manages installs. Manifests: latest.yml (Windows), latest-mac.yml, latest-linux.yml, latest-linux-arm64.yml.

GITHUB ACTIONS MATRIX (labels from GitHub runner docs and changelog, 2026):
- include: {os: ubuntu-24.04, args: '--linux --x64'}, {os: ubuntu-24.04-arm, args: '--linux --arm64'}, {os: windows-latest, args: '--win --x64'}, {os: macos-26, args: '--mac --arm64'}, {os: macos-26-intel (or macos-15-intel), args: '--mac --x64'}.
- Steps: actions/checkout, actions/setup-node (node 24, cache npm), npm ci (installs that runner's Claude package), npm run build, npx electron-builder ${{ matrix.args }} --publish always, with env GH_TOKEN: ${{ secrets.GITHUB_TOKEN }} (permissions: contents: write) and the Apple and CSC secrets on mac.
- Trigger on tags v*. Every job uploads to the same draft release, then publish it.
- Manifest clash: separate mac arm64 and x64 jobs each upload latest-mac.yml and the last one wins. Either build both mac archs in one job (on the arm runner: npm i --no-save --force @anthropic-ai/claude-agent-sdk-darwin-x64@<same version>, with a per-arch files filter using the ${arch} macro) or add a final job that merges the two YAML files. The same applies to Windows x64/arm64 and latest.yml. Ship Windows x64 only at first. Linux manifests have distinct names per arch.

LOCAL SERVER SECURITY (Fastify):
- await app.listen({ host: '127.0.0.1', port: 0 }), then const { port } = app.server.address(), then process.parentPort.postMessage({ type: 'ready', port }).
- Token: crypto.randomBytes(32).toString('base64url'), created in main and passed in the utilityProcess env or by postMessage.
- addHook('onRequest'):
  - if (!['127.0.0.1:'+port, 'localhost:'+port].includes(req.headers.host)) reply 403 (DNS rebinding)
  - for upgrades and non-GET requests: if (req.headers.origin && req.headers.origin !== expectedOrigin) reply 403
  - require 'Authorization: Bearer <token>' or a cookie set with session.defaultSession.cookies.set({ url: origin, name: 'ob_token', value: token, httpOnly: true, sameSite: 'strict' }); compare with crypto.timingSafeEqual.
- No @fastify/cors in individual mode.
- BrowserWindow webPreferences { contextIsolation: true, sandbox: true, nodeIntegration: false, preload }. webContents.on('will-navigate') blocks other origins, setWindowOpenHandler opens external links with shell.openExternal.
- Store the token in a 0600 file in userData only if a local CLI needs it.
- A 'LAN access' toggle should be off by default and, when on, require real user auth and TLS, as in enterprise mode.

DESKTOP MODES: show a first-run choice. 'Individual' runs the bundled utilityProcess server with the data dir under app.getPath('userData'), a single local owner account, no org, and the user's own ANTHROPIC_API_KEY stored with safeStorage. 'Enterprise' takes a server URL, loads the remote origin over https, and does not start the local server. Both modes use the same web client.

## Uncertainties

- The network policy blocked electronjs.org, releases.electronjs.org, electron.build and modelcontextprotocol.io, so I could not fetch them. Electron 45.0.0's Node version (v24.22.0) comes from a search snippet of the official blog. 45.6.1's Node 24.23.0 I checked by running the binary. Allowing those hosts in the session network settings would let someone verify the electron-builder publish/auto-update docs and the MCP DNS-rebinding wording directly.
- I did not test node:sqlite under a packaged, fused, signed build, or on Windows and macOS. The tests ran on Linux with the unpackaged electron binary.
- I did not test that electron-builder's ${arch} macro works inside 'files' patterns for picking a per-arch Claude package when building both mac archs in one job. The alternative is separate jobs plus a step that merges latest-mac.yml.
- macOS entitlements for the Bun-compiled Claude binary under hardened runtime (allow-jit / allow-unsigned-executable-memory) and whether re-signing Anthropic's signed binary passes notarization are unverified. This needs a test on a Mac.
- Installer size: the Claude binary is about 428 MB uncompressed for linux-x64. I did not measure compressed NSIS, DMG or AppImage sizes. Downloading the binary on first run, or using an installed claude, may be preferable.
- Claude Code sandbox on native Windows: the docs say commands run unsandboxed, so the sandbox needs WSL2 or a container there. This may change. Re-check code.claude.com before release.
- Licensing for OpenBot: the Agent SDK package says 'SEE LICENSE IN README.md' (Anthropic terms), not MIT. Shipping the native binary inside an MIT-licensed open-source installer, and letting users sign in with claude.ai subscriptions in a third-party app, should be checked against Anthropic's Agent SDK docs and terms. I did not fetch them here. API-key auth is the safe default.
- Docker Desktop thresholds (fewer than 250 employees and less than $10M revenue) come from Docker's FAQ and license pages via search snippets. I did not fetch current per-seat prices, so none are quoted.
- GitHub runner labels (macos-26-intel vs macos-15-intel, windows-11-arm preview status) change often. Check the runner-images docs when writing the workflow.

## Sources

- /home/user/OpenBot/node_modules/@anthropic-ai/claude-agent-sdk/README.md (sections 'The /core entry' and 'Compiled binaries (bun build --compile)'), SDK 0.3.337
- /home/user/OpenBot/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts (pathToClaudeCodeExecutable, sandbox option docs) and package.json optionalDependencies
- https://nodejs.org/docs/latest-v24.x/api/sqlite.html (v24.23.0: Stability 1.2 Release candidate since v24.15.0)
- https://nodejs.org/api/sqlite.html (v26.14.0: RC since v25.7.0; DatabaseSync deprecated alias DEP0210)
- https://www.electronjs.org/blog/electron-45-0 (from search snippet only; host blocked for fetch): Chromium 156.0.8078.48, V8 15.6, Node v24.22.0
- npm registry: electron dist-tags (latest 45.6.1, 2026-12-03), electron-builder 26.18.0, electron-updater 6.8.11, better-sqlite3 13.2.0, @libsql/client 0.18.0, @electron/rebuild 4.2.1
- Local test: Electron 45.6.1 binary run in /tmp/claude-0/s/621603937058/scratchpad/etest (node 24.23.0, node:sqlite OK in main, utilityProcess, ELECTRON_RUN_AS_NODE)
- https://raw.githubusercontent.com/electron/electron/main/docs/api/utility-process.md
- https://raw.githubusercontent.com/electron/electron/main/docs/tutorial/asar-archives.md
- electron-builder 26.18.0 app-builder-lib/scheme.json (asar, asarUnpack, electronFuses incl. runAsNode description, mac target/notarize/hardenedRuntime/mergeASARs/singleArchFiles, nsis options, GithubOptions)
- https://code.claude.com/docs/en/sandboxing
- https://docs.github.com/en/actions/reference/runners/github-hosted-runners
- https://github.blog/changelog/2026-02-26-macos-26-is-now-generally-available-for-github-hosted-runners/
- https://docs.docker.com/subscription/desktop-license/ and https://www.docker.com/pricing/faq (via search snippets)
