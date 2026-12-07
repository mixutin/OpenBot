# Research: computer-use

_Collected 2026-12-07 by research agents. Verify prices before relying on them._

## Recommendation

1) Do not count on a built-in tool. As of 2026-12-07, Claude Code's computer use (the built-in `computer-use` MCP server) only runs on macOS in the CLI, or macOS/Windows in the Desktop app. It needs an interactive session, claude.ai login, and per-app approval. It does not work on Linux, in `-p`/headless mode, through the Agent SDK in a container, or with Bedrock/Vertex/Foundry. The tools reference has no screenshot, mouse or keyboard tool. Write your own small in-process MCP server with the Agent SDK's `createSdkMcpServer` + `tool()`. It runs inside the agent's container and shells out to `xdotool` and a screenshot command on DISPLAY=:1. Name the tools after Anthropic's computer toolset actions (screenshot, left_click, double_click, right_click, mouse_move, left_click_drag, scroll, type, key, wait, cursor_position, zoom) so the model's computer-use habits carry over. Return screenshots as `{type:"image", data:<base64 without data: prefix>, mimeType:"image/png"}`. Make the X screen exactly the size you send, 1280x800 (or 1024x768). Then no coordinate scaling is needed and you stay within Anthropic's guidance (XGA to 1280x800, never above 1920x1080). The open-source Linux servers (agent-sh/computer-use-linux in Rust, SebastianBaltes/claude_code_computer_use_mcp, tak-uukti/linux-computer-use, maxionice/codex-computer-use-linux, MONTBRAIN/vadgr-computer-use) are useful as reference. But your own tool set is about 150 lines of TypeScript and avoids third-party code running inside every agent. Pick one of them only if you want AT-SPI accessibility-tree targeting.
2) Desktop stack: use one VNC-capable X server per container. Simplest is TigerVNC's `Xvnc` (X server and VNC in one process), or Xvfb + x11vnc as in Anthropic's computer-use-demo. Add a light window manager (XFCE, or Openbox/Fluxbox + tint2 for smaller images), Firefox ESR, Noto/DejaVu/Liberation fonts and xdotool. Do not publish VNC or noVNC ports. Your Node server authenticates the browser's WebSocket upgrade with its session, then bridges WebSocket frames to the container's VNC TCP port on the internal Docker network. That is a websockify replacement written with `ws` + `net`, so the container needs no websockify or noVNC. In React, embed `@novnc/novnc` 1.7.0 (`import RFB from "@novnc/novnc"`, ESM) and create `new RFB(div, wsUrl, {shared:true})`. Use `viewOnly=true` for watchers and false on take-over, with `scaleViewport=true`. To enforce take-over on the server, run a second view-only VNC listener and send each user to the port their role allows. Use KasmVNC only if you later need higher frame rates. It has its own web client and auth, so it replaces noVNC rather than plugging into it.
3) Security: one container per agent with a non-root user and no sudo. Use `--cap-drop=ALL --security-opt no-new-privileges` and Docker's default seccomp/AppArmor profiles, never `--privileged`, never mount the Docker socket. Set memory, CPU and pids limits and `--shm-size=1g`. Use `--read-only` with tmpfs for /tmp, /run and caches, plus one writable workspace volume. Put agents on an internal bridge network whose egress goes through an allowlisting proxy. In enterprise mode on Linux VPSes, offer gVisor (`--runtime=runsc`) as an optional extra layer. Use Sysbox only if agents must run Docker themselves. In individual mode on Windows or macOS, Docker Desktop's VM is the isolation boundary, and gVisor is Linux-only.

## Options

### A. Claude Code built-in computer use (computer-use MCP server)

**How it works:** A built-in MCP server named `computer-use`, enabled in `/mcp`, that controls the real desktop with per-app approval and screenshots downscaled automatically.

**Costs:** Included in Pro/Max/Ultra plans, public beta on Team/Enterprise (v2.1.336+, an Owner must turn it on). No extra charge listed.

**Pros:** Nothing to build. Anthropic maintains the safety guardrails: per-app approval, Esc to abort, terminal hidden from screenshots.

**Cons:** Not usable for this project. The CLI is macOS-only, Desktop is macOS/Windows only, it needs an interactive session (not `-p`) and claude.ai auth (no Bedrock/Vertex/Foundry), and only one session per machine can use it. Not available on headless Linux or inside containers.

### B. Your own in-process MCP server (Agent SDK createSdkMcpServer + xdotool + screenshot)

**How it works:** Inside each agent container the runner registers `createSdkMcpServer({name:'desktop', tools:[...]})`. Tool handlers run `xdotool` (mousemove/click/type/key/getmouselocation, scroll = click buttons 4/5/6/7) and a screenshot command (`import -window root png:-` from ImageMagick, or scrot/xwd) via execFile with DISPLAY=:1, then return image blocks. Pass `mcpServers: {desktop: server}` and allowedTools `mcp__desktop__*` to query().

**Costs:** Open-source apt packages only. A 1280x800 PNG costs roughly 1.3k input tokens per screenshot (ceil(w/28)*ceil(h/28) for current models), which is the main ongoing cost.

**Pros:** Small, fully under your control. No extra process or third-party code. Works the same on a VPS and on a user's PC with Docker. You can add `always_ask` permission policies for risky actions and stream screenshots to the UI.

**Cons:** You maintain it yourself, including key-name mapping (xdotool keysyms), typing delays and reading layouts. Clicking by coordinates is less robust than accessibility-tree targeting.

### C. An existing open-source Linux computer-use MCP server (stdio)

**How it works:** Run, for example, agent-sh/computer-use-linux (Rust, X11 and Wayland), SebastianBaltes/claude_code_computer_use_mcp (X11: xdotool/scrot/ImageMagick), tak-uukti/linux-computer-use (Python: AT-SPI + xdotool + scrot), AdvisorAGI/claude-workman (accessibility-tree first, xdotool fallback), maxionice/codex-computer-use-linux, or MONTBRAIN/vadgr-computer-use (Python, xdotool + mss) as a stdio MCP server in the container.

**Costs:** Free (open source). Licenses and activity were not verified (see uncertainties).

**Pros:** Ready to use quickly. Some add AT-SPI accessibility-tree targeting, which can beat raw coordinates.

**Cons:** Maturity and maintenance not verified. Third-party code in every agent container. Adds a language runtime (Rust binary or Python) to the image. Tool names and schemas may not match Anthropic's action names.

### D. Desktop stack: Xvnc (TigerVNC) or Xvfb + x11vnc, proxied by the Node server, @novnc/novnc in React

**How it works:** In the container: an X server with VNC built in (Xvnc), or Xvfb plus x11vnc as Anthropic's demo does, at 1280x800x24, a window manager and Firefox ESR. VNC listens only on the internal Docker network. The Node server checks the session cookie or a short-lived token on the HTTP `upgrade` event, opens `net.connect(5900, containerIp)` and pipes binary WebSocket messages both ways. The browser uses `new RFB(el, 'wss://app/api/agents/:id/vnc?t=...')` from @novnc/novnc 1.7.0.

**Costs:** Free. noVNC is open source. x11vnc/TigerVNC/Xvfb are Debian packages.

**Pros:** Proven pattern; Anthropic's reference container uses Xvfb + x11vnc + noVNC 1.5.0 + websockify 0.12.0. No websockify needed in the container. The VNC port is never exposed. Several people can watch at once with shared=true. Take-over is a viewOnly toggle.

**Cons:** VNC over the WAN uses more bandwidth than WebRTC/H.264 streaming. Server-side take-over control needs a second view-only listener or RFB message filtering. The @novnc/novnc ESM build may need bundler settings.

### E. KasmVNC

**How it works:** A VNC server with its own web server and web client (a noVNC fork baked in). It replaces Xvfb + x11vnc + noVNC and serves the desktop over HTTPS/WebSocket itself.

**Costs:** Free (open source; license not confirmed in sources read). The latest release seen is 1.5.2 (October, year not shown) and 1.5.1 added Ubuntu 26.04 packages.

**Pros:** Better streaming (marketed as up to 4K/60fps lossless), built-in auth and clipboard. React wrapper `react-kasmvnc` exists.

**Cons:** Its web client and protocol extensions differ from stock noVNC RFB. Brings its own auth, which overlaps with your Node auth. Heavier image. More moving parts for a 'watch and take over' feature that stock VNC already covers.

### F. Optional stronger isolation: gVisor (runsc) or Sysbox

**How it works:** gVisor: install runsc and run `runsc install` (which registers a `runsc` runtime in /etc/docker/daemon.json), restart Docker, start agent containers with `--runtime=runsc`. Sysbox: an alternative runc runtime that lets unprivileged containers run systemd or Docker inside.

**Costs:** Free (open source). Some CPU and syscall overhead with gVisor.

**Pros:** gVisor puts a user-space kernel between the agent and the host kernel, which suits running untrusted agent and browser code on a shared VPS. Sysbox avoids `--privileged` when agents need Docker-in-Docker.

**Cons:** Linux hosts only, not Docker Desktop on Windows/macOS. Xvfb/Xvnc, MIT-SHM and browser behaviour under gVisor are not documented in the sources read and must be tested (use x11vnc `-noshm` if SHM fails). An extra ops step for self-hosters, so keep it optional.

## Implementation notes

VERIFIED FACTS (2026-12-07):
- Claude Code computer use page (code.claude.com/docs/en/computer-use): built-in MCP server `computer-use`. CLI is macOS only; Desktop is macOS and Windows. Requires an interactive session (not `-p`), claude.ai auth (not Bedrock, Google Cloud Agent Platform or Foundry), Pro/Max/Ultra (beta on Team/Enterprise, v2.1.336+). One session per machine holds a lock. Screenshots are downscaled automatically (e.g. 3456x2234 to about 1372x887).
- Tools reference: no built-in screenshot, mouse or keyboard tool. The Read tool returns PNG/JPEG/GIF/WebP as images and resizes large ones.
- Agent SDK custom tools (code.claude.com/docs/en/agent-sdk/custom-tools): `import { tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk"`. Zod schemas. The handler returns `{content:[...], isError?, structuredContent?}`. Image block is `{type:"image", data:"<raw base64, no data: prefix>", mimeType:"image/png"}`. PNG/JPEG/GIF/WebP reach Claude as images; other types are saved to disk and passed as a path. Register with `query({prompt, options:{mcpServers:{desktop: server}, allowedTools:["mcp__desktop__*"], tools:[...builtins you keep]}})`. Tool search defers SDK MCP tools by default; pass `alwaysLoad: true` in `createSdkMcpServer` options to keep the desktop tools loaded. Mark screenshot/cursor_position with `annotations:{readOnlyHint:true}`. `permission_policy: "always_ask"` (TypeScript, SDK >=0.3.301) routes chosen tools to canUseTool, which you can use for human approval. Current npm versions: @anthropic-ai/claude-agent-sdk 0.3.337, @modelcontextprotocol/sdk 1.32.2 (if you build a standalone stdio server instead).
- Anthropic computer-use API (platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool): current type `computer_toolset_20260801` (no beta header) with 17 actions: screenshot, zoom{region:[x0,y0,x1,y1]}, cursor_position, left_click, right_click, middle_click, double_click, triple_click (optional coordinate, optional text for modifiers), left_click_drag{start_coordinate,coordinate}, mouse_move, left_mouse_down, left_mouse_up, scroll{scroll_direction,scroll_amount,coordinate?}, type{text}, key{text,repeat 1-100}, hold_key{text,duration<=300}, wait{duration<=300}. Older `computer_20251124` returns 400 on Opus 5.5 / Sonnet 5.5 / Haiku 5.5. Recommended resolution: 1024x768 or 1280x720 for desktops, 1280x800 or 1366x768 for web apps, never above 1920x1080. Image limits for Opus 4.7+ and toolset models: 2576 px long edge and 4784 visual tokens (ceil(w/28)*ceil(h/28)). The API rejects oversized images and does not downscale them. Coordinates are in screenshot pixel space, so if you downscale, divide coordinates by the scale before clicking. Security guidance: dedicated VM or container with minimal privileges, no sensitive logins, domain allowlist, human confirmation for consequential actions. These API tool types are not exposed through Claude Code/Agent SDK, which only offers its own tools plus MCP. Use B to mirror the names.
- Anthropic reference container (claude-quickstarts/computer-use-demo/Dockerfile): ubuntu:22.04. apt packages: xvfb xterm xdotool scrot imagemagick sudo mutter x11vnc, plus libreoffice, firefox-esr (mozillateam PPA), x11-apps, xpdf, gedit, xpaint, tint2, galculator, pcmanfm, unzip. noVNC v1.5.0 cloned to /opt/noVNC with websockify v0.12.0. User `computeruse` with passwordless sudo (don't copy the sudo). Python via pyenv. Env DISPLAY_NUM=1, WIDTH=1024, HEIGHT=768. Entrypoint ./entrypoint.sh. No EXPOSE.
- noVNC: npm `@novnc/novnc` latest 1.7.0 (modified 2026-12-02). package.json has `"type":"module"` and `"exports":"./core/rfb.js"`, so use `import RFB from "@novnc/novnc"`. The older deep import `@novnc/novnc/core/rfb` is blocked by the exports map. RFB API: `new RFB(target, urlOrChannel, {shared, credentials:{username,password,target}, repeaterID, wsProtocols})`. urlOrChannel can be a URL, a WebSocket or an RTCDataChannel. Properties: viewOnly, scaleViewport, resizeSession, clipViewport, qualityLevel 0-9 (default 6), compressionLevel 0-9 (default 2), focusOnClick. Events: connect, disconnect (detail.clean), credentialsrequired, clipboard (detail.text), desktopname. Methods: disconnect(), sendCredentials(), sendCtrlAltDel(), clipboardPasteFrom(text), focus(). Wrapper alternative: react-vnc 3.2.0 (last modified 2025-11).

MINIMAL DOCKERFILE OUTLINE (my synthesis, not copied):
FROM debian:trixie-slim  (Debian ships firefox-esr and a real chromium .deb; Ubuntu's chromium is a snap)
RUN apt-get update && apt-get install -y --no-install-recommends tigervnc-standalone-server (or: xvfb x11vnc) xfce4 xfce4-terminal dbus-x11 (or lighter: openbox tint2) xdotool imagemagick (or scrot) x11-utils xauth firefox-esr fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji fonts-dejavu fonts-liberation2 ca-certificates tini nodejs git && rm -rf /var/lib/apt/lists/*
RUN useradd -m -u 1000 -s /bin/bash agent   (no sudo)
ENV DISPLAY=:1 WIDTH=1280 HEIGHT=800
USER agent; WORKDIR /home/agent/workspace
ENTRYPOINT ["tini","--","/usr/local/bin/start-desktop.sh"]
start-desktop.sh: `Xvnc :1 -geometry ${WIDTH}x${HEIGHT} -depth 24 -rfbport 5900 -SecurityTypes VncAuth -PasswordFile ~/.vnc/passwd &` (or `Xvfb :1 -screen 0 1280x800x24 -nolisten tcp & x11vnc -display :1 -forever -shared -rfbport 5900 -rfbauth ~/.vnc/passwd -noxdamage &`, plus a second `x11vnc ... -viewonly -rfbport 5901` for watchers), then `startxfce4 &` (or openbox), then the agent runner (node).
Screenshot tool: `execFile('import',['-display',':1','-window','root','png:-'])` and base64 the stdout. If the screen is already 1280x800 no resize is needed; otherwise `-resize 1280x800` and keep the scale factor. Click: `xdotool mousemove --sync X Y click 1` (`--repeat 2` for double-click). Type: `xdotool type --delay 12 -- "$text"`. Key: `xdotool key -- ctrl+l` (map Anthropic key names like "Return"/"ctrl+a" to keysyms). Scroll: `xdotool click --repeat N 4|5|6|7`. Cursor: `xdotool getmouselocation --shell`. After each action wait about 300-500 ms and optionally return a fresh screenshot.

NODE PROXY (authenticated, no websockify):
`const wss = new WebSocketServer({ noServer: true }); server.on('upgrade', async (req, sock, head) => { const user = await authFromCookieOrToken(req); if (!user || !canView(user, agentId)) return sock.destroy(); wss.handleUpgrade(req, sock, head, ws => { const port = canControl(user, agentId) ? 5900 : 5901; const tcp = net.connect(port, containerIp); ws.on('message', d => tcp.write(d)); tcp.on('data', d => ws.send(d)); ws.on('close', () => tcp.destroy()); tcp.on('close', () => ws.close()); }); });`. Set ws binaryType to nodebuffer. If you keep VNC passwords, either have the server send the per-container password to authorized clients in the RFB `credentials` option, or rely on internal-network isolation with `-SecurityTypes None` bound to the agent network only.

DOCKER RUN FLAGS (per agent):
`--user 1000:1000 --cap-drop=ALL --security-opt no-new-privileges:true --read-only --tmpfs /tmp:rw,nosuid,size=512m --tmpfs /run --tmpfs /home/agent/.cache -v agent-<id>-ws:/home/agent/workspace --shm-size=1g --memory=4g --cpus=2 --pids-limit=512 --network agents-internal [--runtime=runsc]`. Do not use --privileged or -p for 5900/5901. Do not mount docker.sock. Route egress through an allowlisting HTTP(S) proxy container (HTTPS_PROXY env) and block direct egress with an `internal: true` network or DOCKER-USER iptables rules. Chromium under cap-drop without user namespaces needs `--no-sandbox` (weaker), so prefer Firefox ESR. gVisor: `runsc install` writes the runtime into /etc/docker/daemon.json; restart dockerd; verify with `docker info`; run with `--runtime=runsc`. Optionally enable userns-remap or rootless Docker on the host.

## Uncertainties

- Open-source Linux computer-use MCP servers: GitHub API access was blocked in this session and cdn.jsdelivr.net was not reachable, so stars, last commit dates and licenses were not verified. The only figure found was about 655 stars for agent-sh/computer-use-linux (from TypingMind). npm @agent-sh/computer-use-linux is at 0.7.64, modified 2026-11-26, which suggests it is active.
- KasmVNC docs (kasmweb.com), gvisor.dev and docs.docker.com could not be fetched: those hosts are outside this session's allowed network domains and would need to be allowed to verify further. The KasmVNC license (believed GPL-2.0, from TigerVNC) and the year of the 1.5.2 release are unconfirmed. gVisor install steps come from search snippets and the Arm install guide.
- Whether Xvfb/Xvnc, MIT-SHM, XFCE and Firefox work cleanly under gVisor runsc is not documented in the sources read. Test it, and expect to need x11vnc -noshm or similar.
- @novnc/novnc 1.5+ ESM build: some versions used top-level await in browser detection, which can require `build.target: 'esnext'` (Vite/esbuild). Not verified for 1.7.0.
- It is inferred, not stated in docs, that the Agent SDK cannot pass raw API tool types such as computer_toolset_20260801 to the model. The SDK docs only describe built-in Claude Code tools plus MCP/custom tools.
- Claude Code's computer use availability may expand (e.g. Linux CLI) after this date. The page read on 2026-12-07 says the CLI is macOS-only.
- Token cost per screenshot (~1.3k tokens at 1280x800) is computed from the documented ceil(w/28)*ceil(h/28) formula, not measured. No pricing pages were consulted, and none were needed for this question.

## Sources

- https://code.claude.com/docs/en/computer-use
- https://code.claude.com/docs/en/tools-reference
- https://code.claude.com/docs/en/agent-sdk/custom-tools
- https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool
- https://github.com/anthropics/claude-quickstarts/tree/main/computer-use-demo (Dockerfile via raw.githubusercontent.com)
- https://raw.githubusercontent.com/novnc/noVNC/master/docs/API.md
- npm registry: @novnc/novnc 1.7.0 (exports ./core/rfb.js, type module), @anthropic-ai/claude-agent-sdk 0.3.337, @modelcontextprotocol/sdk 1.32.2, react-vnc 3.2.0 (queried 2026-12-07)
- https://glama.ai/mcp/servers/nhbd8og6zk (SebastianBaltes/claude_code_computer_use_mcp)
- https://github.com/maxionice/codex-computer-use-linux
- https://glama.ai/mcp/servers/b1n5ew5ktd (tak-uukti/linux-computer-use)
- https://glama.ai/mcp/servers/ebmgajfuvx (AdvisorAGI/claude-workman)
- https://glama.ai/mcp/servers/agent-sh/computer-use-linux
- https://www.typingmind.com/mcp/computer-use-linux
- https://pypi.org/project/vadgr-computer-use/
- https://github.com/kasmtech/KasmVNC/releases
- https://github.com/kasmtech/novnc
- https://gvisor.dev/docs/user_guide/docker (via search snippet only)
- https://learn.arm.com/install-guides/gvisor/
- https://cheatsheetseries.owasp.org/cheatsheets/Docker_Security_Cheat_Sheet.html
- https://github.com/novnc/noVNC/wiki/Proxying-with-nginx
- https://www.npmjs.com/package/@simplemnt/node-websockify
