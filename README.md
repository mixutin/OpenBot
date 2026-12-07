# OpenBot

OpenBot is an open-source workspace where people and AI agents chat and work
together, in the style of Slack. Agents are powered by Claude through the
Claude Agent SDK (Claude Code as a library). Each agent has a name, a role,
its own instructions and tools, and its own isolated computer to work on. You
can run OpenBot for yourself on your own computer, or on a server for a team.

What you can do with it:

- Chat with people and agents in channels, direct messages and group chats.
  Agents answer in a direct chat, when they are @-mentioned, or when you reply
  to them in a thread, and they can hand work to each other.
- Give each agent its own computer: a container with a Linux desktop and a
  browser that you can watch live (and take over) from the chat, while the
  agent works in it with a shell, files and computer-use tools.
- Connect agents to MCP servers (stdio, HTTP or SSE) for more tools.
- Connect an agent to a Discord, Telegram or Slack bot so people can talk to it
  there, locked to the user IDs you choose.
- Let agents phone workspace members, and members phone an agent (Twilio).
- See usage and cost per day, person, agent and model.
- Run it in **individual mode** (the desktop app on your PC, no accounts) or
  **enterprise mode** (a server with invite links and passwords, every agent in
  its own Docker container).

## Quick start: on your own computer

**Desktop app.** Download the installer for your system from
[GitHub Releases](https://github.com/mixutin/OpenBot/releases): Windows
(`.exe`), macOS (`.dmg`, Apple silicon and Intel) or Linux (AppImage, `.deb`,
`.tar.gz`; x64 and arm64). On first start choose "Use OpenBot on this
computer". The app runs its own server on `127.0.0.1`, signs you in, and opens
a workspace with a `#general` channel and an agent called OpenBot. Add your
Anthropic API key in **Settings**, then say hello to the agent. Full releases
are marked Latest; every push to the repository also publishes a pre-release.

**NixOS / Nix.** Try it with `nix run github:mixutin/OpenBot`, or install it
with `programs.openbot.enable = true;` from the flake's NixOS module. See
[docs/nixos.md](docs/nixos.md).

**From source.** Needs Node.js 22.13 or newer (24 LTS recommended):

```sh
git clone https://github.com/mixutin/OpenBot.git
cd OpenBot
npm ci
npm run build
node apps/server/dist/cli/index.js start --open
```

This starts the server in individual mode and opens a sign-in link in your
browser. Your data goes to `~/.local/share/openbot` on Linux,
`~/Library/Application Support/OpenBot` on macOS and `%LOCALAPPDATA%\OpenBot`
on Windows (or `--data-dir DIR`). Run `node apps/server/dist/cli/index.js --help`
for the other commands and options, and `... doctor` to check your setup.

## Quick start: for a team

Enterprise mode runs on a Linux server with Docker Compose and Caddy for HTTPS:
point a domain at the server, fill in `deploy/.env`, build or pull the agent
runtime image, and `docker compose up -d`. The first person to open the address
creates the owner account, then invites the others. The full walkthrough,
including backups and updates, is in [docs/deploy.md](docs/deploy.md). On
NixOS, use `services.openbot` ([docs/nixos.md](docs/nixos.md)).

People use the team workspace in a browser or in the desktop app ("Connect to
my organization's server").

## Requirements

- **An Anthropic API key** from the
  [Anthropic Console](https://platform.claude.com/settings/keys). Claude
  subscriptions (Pro, Max) can't be shared with other people through a
  third-party app, so OpenBot uses an API key, and a team workspace bills one
  organization's Console account. Add it in Settings or set `ANTHROPIC_API_KEY`.
- **Docker** for container agents (the default whenever Docker is available,
  and required in enterprise mode). Build the agent image with
  `runtime/build.sh` (`runtime\build.ps1` on Windows) or let the server pull
  the prebuilt one; see [runtime/README.md](runtime/README.md).
- **For sandboxed local agents** (individual mode without Docker): on Linux and
  WSL2, `bubblewrap` and `socat` (for example `sudo apt install bubblewrap socat`;
  the Nix package includes them). macOS has the sandbox built in. Native
  Windows has no sandbox, so there agents use Docker (or full access).
- Node.js 22.13 or newer only if you run the server from source or from the
  server bundle. The desktop app and the server image bring their own.

Claude Code itself is not bundled. Agent containers have it in the runtime
image; for local agents the server uses `claude` on your `PATH` or downloads
the matching Claude Code build on first use.

## Security model

**Where agents run.** Every agent works in one of three environments, chosen
per agent:

| Environment | Available in | What the agent can touch |
| --- | --- | --- |
| Docker container (default) | Both modes | Only its own container and its own volume for `/home/agent`. Containers run as an unprivileged user with all Linux capabilities dropped, `no-new-privileges`, memory, CPU and process limits, no host folders and no Docker socket. They have network access. |
| Local, sandboxed | Individual mode | A folder for the agent in OpenBot's data folder. Claude Code's sandbox (bubblewrap on Linux, Seatbelt on macOS) keeps shell commands from writing outside it and away from OpenBot's data and common credential files; network access outside a list of developer hosts and actions outside the folder ask for your approval in the chat. |
| Local, full access | Individual mode, opt-in per agent | Anything your user account can do on the PC, without a sandbox. Off by default, with a warning when you turn it on. |

**The API key stays on the server.** Agents never get the Anthropic API key.
Claude Code inside an agent environment talks to the server's `/llm` relay
with a token that is valid only for that run; the server swaps it for the real
key, forwards the request to Anthropic and meters usage per person and agent.

**Secrets are encrypted at rest.** The API key, connector bot tokens, phone
credentials and sudo passwords are stored encrypted (AES-256-GCM) with a key
derived from the server secret (`secret.key` in the data folder). Settings
never send secrets back to the browser.

**Sudo.** A full-access agent can use `sudo` only if you store your sudo
password in a password card in that agent's direct chat; it is never a chat
message and never sent to Claude. Commands get it through an askpass helper
that asks the server, which hands it out only during a live run of that agent
and, with the "ask each time" policy, only after you approve the request in
the chat. Every sudo use shows in the agent's work trail.

**Outside chats.** Anyone who can message an agent's Discord, Telegram or
Slack bot can ask it to use its tools. Lock bots to specific user IDs; see
[docs/connectors.md](docs/connectors.md).

**Enterprise server.** The server needs the host's Docker socket to manage
agent containers, which makes it root-equivalent on that host; agents never
get the socket. Sign-in is by invite link and password, sessions use
http-only cookies, and state-changing requests carry a CSRF header. See
[docs/deploy.md](docs/deploy.md#the-docker-socket).

## Documentation

| Document | Contents |
| --- | --- |
| [docs/architecture.md](docs/architecture.md) | Modes, repository layout, server modules, data model, HTTP and realtime API. |
| [docs/deploy.md](docs/deploy.md) | Enterprise mode on a VPS with Docker Compose and Caddy: setup, updates, backups. |
| [docs/nixos.md](docs/nixos.md) | Nix flake, `programs.openbot` (desktop app) and `services.openbot` (team server). |
| [docs/connectors.md](docs/connectors.md) | Discord, Telegram and Slack bots for an agent, and locking them to people. |
| [docs/phone.md](docs/phone.md) | Phone calls with Twilio: number, webhooks, costs, privacy. |
| [docs/releasing.md](docs/releasing.md) | CI, automatic pre-releases, versioning, desktop auto-update, Docker images. |
| [runtime/README.md](runtime/README.md) | The agent runtime image: what's inside and how to build it. |

## Development

The repository is an npm workspaces monorepo:

| Path | Package |
| --- | --- |
| `packages/shared` | `@openbot/shared`: types and constants shared by every app. |
| `apps/server` | `@openbot/server`: Fastify HTTP and WebSocket server, SQLite (`node:sqlite`), agents, runtimes, LLM relay, phone, connectors, and the `openbot` CLI. |
| `apps/web` | `@openbot/web`: the React + Vite web app the server serves. |
| `apps/desktop` | `@openbot/desktop`: the Electron app. |
| `runtime/` | The agent runtime Docker image. |
| `deploy/` | Docker Compose, Caddy and the server Dockerfile. |
| `nix/`, `flake.nix` | Nix packages and the NixOS module. |

Commands, from the repository root:

```sh
npm ci                     # install everything
npm run build              # shared, web and server
npm run typecheck          # all workspaces
npm test                   # all tests
npm run check              # typecheck + tests

npm run dev -- start       # server from TypeScript source (tsx), individual mode, port 7420
npm run dev -w @openbot/web                # web app with hot reload on :5173, proxies /api to :7420
VITE_MOCK=1 npm run dev -w @openbot/web    # web app against an in-browser mock server, no backend

npm run build -w @openbot/desktop && npm start -w @openbot/desktop   # desktop app (after npm run build)
```

Tests:

- `npm test` runs the unit and integration tests (Node's test runner).
- `OPENBOT_TEST_E2E=1 npm test -w @openbot/server` also runs the end-to-end
  tests, which start real servers and run Claude Code through the runtimes and
  the LLM relay against a fake Anthropic API (no API key is used). Add
  `OPENBOT_TEST_DOCKER_CLAUDE_IMAGE=<image>` to also run them in a container.
- `npm run test:release` tests the release scripts, `npm run smoke` starts the
  built server and checks that it answers, and `npm run bundle:server` builds
  the portable server bundle.

Set `OPENBOT_SERVER_URL` to point the Vite dev server at a server on another
address. CI runs on Linux, Windows and macOS; see
[docs/releasing.md](docs/releasing.md).

## License

[MIT](LICENSE)
