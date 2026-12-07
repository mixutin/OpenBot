# OpenBot agent runtime image

`openbot/agent-runtime` is the workspace one AI employee works in when it uses the Docker
runtime (the default in both individual and enterprise mode when Docker is available). Each agent
gets one long-lived container from this image and a persistent volume for `/home/agent`. Claude
Code runs inside the container, so its shell, file and desktop tools act only there; nothing on the
host changes.

## Build

From the repository root:

```sh
docker build -t openbot/agent-runtime:latest runtime
# or
runtime/build.sh                      # Linux, macOS, WSL
.\runtime\build.ps1                   # Windows PowerShell
```

Pin the Claude Code version with `--build-arg CLAUDE_CODE_VERSION=2.1.337`
(`build.ps1 -ClaudeCodeVersion 2.1.337`). The default is `latest` at build time. Claude Code's
auto-updater is off inside the image; rebuild to update it and the Debian packages.

## What's inside

| | |
| --- | --- |
| Base | Debian 12 (bookworm) slim, locale `en_US.UTF-8`, time zone from `TZ` |
| User | `agent` (uid 1000, gid 1000), home `/home/agent`, working folder `/home/agent/work`. No sudo. |
| Node.js | 22 LTS with npm (copied from the official `node:22-bookworm-slim` image) |
| Claude Code | `claude` on `PATH` (npm package `@anthropic-ai/claude-code`) |
| Dev tools | git, curl, wget, ca-certificates, openssh-client, python3 + pip + venv, build-essential, jq, ripgrep, unzip, zip, xz-utils, less, nano, tree, file, procps |
| Desktop | Xvfb on display `:1`, Openbox window manager, tint2 panel (launchers, windows, clock), PCManFM desktop icons, LXTerminal, Firefox ESR with desktop and panel shortcuts |
| Remote view | x11vnc on `localhost:5900` (inside the container only), websockify + noVNC on `0.0.0.0:6080` |
| Computer use | xdotool, ImageMagick, and the desktop-control MCP server at `/opt/openbot/desktop-mcp.js` ([tools](desktop-mcp/README.md)) |
| Fonts | DejaVu, Noto (core), Noto Color Emoji |
| Init | `tini` as PID 1, then `/opt/openbot/entrypoint.sh` |

Files under `/opt/openbot`:

| Path | Purpose |
| --- | --- |
| `entrypoint.sh` | Starts and supervises the desktop, then keeps the container running. |
| `healthcheck.sh` | Docker health check: display answers and noVNC is served (always healthy with `DESKTOP=0`). |
| `desktop-mcp.js` | Desktop-control MCP server (stdio), one bundled file. |
| `mcp.json` | Claude Code MCP config for it (`claude --mcp-config /opt/openbot/mcp.json`). |
| `desktop/` | Panel config and the default desktop settings copied into the home folder on first start. |

Only port **6080** is exposed. VNC itself never leaves the container.

## Startup

`entrypoint.sh` (POSIX sh) runs as `agent`:

1. Creates `~/work` and, on first start, seeds desktop settings and shortcuts into the home folder
   (a marker in `~/.config/openbot/` stops it from overwriting later changes).
2. Starts a dbus session bus, then Xvfb on `:1` and waits for the X socket.
3. Starts Openbox, tint2, the PCManFM desktop, x11vnc (`-localhost -forever -shared -noxdamage`)
   and websockify serving noVNC on `0.0.0.0:6080` → `localhost:5900`.
4. Restarts any of these when it exits (backing off up to 30 seconds); parts that need X wait for
   it, so the desktop recovers on its own if Xvfb crashes.
5. Stays running so the server can `docker exec` commands. `docker stop` shuts everything down
   cleanly.

With `DESKTOP=0` steps 2 to 4 are skipped: a shell-only environment for agents that don't need a
screen. Arguments after the image name run as a command once startup is done, and the container
stops when that command exits (useful for debugging: `docker run --rm -it openbot/agent-runtime bash`).

Logs go to `/tmp/openbot-runtime.log` (supervisor messages also go to `docker logs`).

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `DESKTOP` | `1` | `0` (or `false`, `no`, `off`) skips the desktop stack. |
| `SCREEN_WIDTH` | `1280` | Screen width in pixels (640 to 7680). |
| `SCREEN_HEIGHT` | `800` | Screen height in pixels (480 to 4320). |
| `SCREEN_DEPTH` | `24` | Colour depth, `16` or `24`. |
| `TZ` | `UTC` | Time zone, for example `Europe/Helsinki`. An unknown name is logged and the desktop uses UTC. |
| `NOVNC_PASSWORD` | unset | Password for the noVNC websocket (Basic auth, user `openbot`). The OpenBot server sets a per-agent one and sends it when it relays the desktop, so other containers on the agents' network can't open this desktop. The web page itself is served without it. |
| `VNC_PASSWORD` | unset | Optional VNC password (VNC only uses the first 8 characters). Note that processes in the container, including the agent, can read container environment variables. |
| `NOVNC_PORT` | `6080` | Port websockify listens on. Keep the default unless you also change the published port. |
| `OPENBOT_RUNTIME_LOG` | `/tmp/openbot-runtime.log` | Log file. |
| `OPENBOT_SCREENSHOT_MAX_SIDE` | `1280` | Longest side of desktop-mcp screenshots. |
| `OPENBOT_BROWSER` | `firefox-esr` | Browser the desktop-mcp `open_url` tool starts. |

Invalid values are logged and replaced by the default.

## Security model

The container is the agent's sandbox. The image does its part: everything runs as the non-root
user `agent`, there is no sudo, and VNC only listens on localhost inside the container. The
OpenBot server (`apps/server/src/runtime/`) is responsible for the rest when it creates a
container:

- **No Docker socket** and no host bind mounts other than what the agent is meant to see. The
  home folder is a named volume (`/home/agent`); deleting the agent deletes container and volume.
- `--cap-drop ALL` and `--security-opt no-new-privileges`.
- Limits: `--memory`, `--cpus` and `--pids-limit`. Give the browser shared memory with
  `--shm-size` (1g recommended; Docker's 64 MB default makes Firefox tabs crash).
- Port 6080 is only reachable by the server: publish it on loopback (`-p 127.0.0.1::6080`) or
  keep it on an internal Docker network. The server proxies it to the web app behind sign-in
  (`GET /api/agents/:id/desktop`). Other agent containers can reach the network too, so the server
  also sets a per-agent `NOVNC_PASSWORD` and, when it runs outside Docker, creates the agents'
  network with inter-container traffic turned off (`com.docker.network.bridge.enable_icc=false`).
- The Anthropic API key never enters the container (see below).

A container created the recommended way:

```sh
docker run -d --name openbot-agent-<agentId> \
  --cap-drop ALL --security-opt no-new-privileges \
  --memory 4g --cpus 2 --pids-limit 1024 --shm-size 1g \
  -v openbot-agent-<agentId>-home:/home/agent \
  -p 127.0.0.1::6080 \
  -e TZ=Europe/Helsinki -e SCREEN_WIDTH=1280 -e SCREEN_HEIGHT=800 -e NOVNC_PASSWORD=<per-agent secret> \
  --label openbot.agent=<agentId> \
  openbot/agent-runtime:latest
```

`docker port openbot-agent-<agentId> 6080` tells the server which loopback port was picked. In
enterprise mode, where the server itself runs in Docker Compose, put agent containers on a
network shared with the server and connect to `openbot-agent-<agentId>:6080` instead of
publishing.

## Running Claude Code in the container

The server runs Claude Code with `docker exec`, through the Agent SDK's `spawnClaudeCodeProcess`
hook: it runs `claude` inside the container with the arguments the SDK asks for, and pipes
stdin/stdout. Run it as `agent` in the working folder and pass only the variables Claude Code
needs (never the server's own environment):

```sh
docker exec -i -u agent -w /home/agent/work \
  -e ANTHROPIC_BASE_URL=<server URL reachable from the container>/llm \
  -e ANTHROPIC_AUTH_TOKEN=<per-agent token> \
  openbot-agent-<agentId> \
  claude <arguments from the SDK>
```

- `ANTHROPIC_BASE_URL` points Claude Code at the server's LLM proxy instead of the Anthropic API.
- `ANTHROPIC_AUTH_TOKEN` is the per-agent token; Claude Code sends it as
  `Authorization: Bearer <token>`. The proxy checks it, swaps in the real API key, forwards the
  request and meters usage. Don't set `ANTHROPIC_API_KEY` in the container.
- Optional: `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` turns off Claude Code's telemetry and
  error reporting.
- The desktop tools: add the MCP server from `/opt/openbot/mcp.json` to the SDK's `mcpServers`
  option (`command: "node"`, `args: ["/opt/openbot/desktop-mcp.js"]`). `DISPLAY=:1` is already set
  in the image.

The container has to reach the server for `/llm`:

- Docker Desktop (Windows, macOS): `http://host.docker.internal:<port>/llm` reaches a server that
  listens on the host's `127.0.0.1`.
- Linux Docker Engine: `host.docker.internal` needs `--add-host host.docker.internal:host-gateway`,
  and it resolves to the Docker bridge address, not loopback, so a server bound only to
  `127.0.0.1` is not reachable that way. The server needs to also listen on the bridge address
  (for example `172.17.0.1`) for the LLM proxy, or run the agent containers with a forwarder.
- Enterprise (Compose): use the server's service name on the shared network, for example
  `http://server:<port>/llm`.

## Quick checks

```sh
docker run -d --name rt-test --cap-drop ALL --security-opt no-new-privileges --shm-size 1g \
  -p 127.0.0.1:6080:6080 openbot/agent-runtime:latest
docker exec -u agent rt-test claude --version
docker exec rt-test cat /tmp/openbot-runtime.log
# Open http://127.0.0.1:6080/vnc.html to see the desktop.
docker rm -f rt-test
```
