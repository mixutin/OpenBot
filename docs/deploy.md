# Deploying OpenBot for a team

This guide sets up OpenBot in enterprise mode on a Linux server (a VPS) with
Docker Compose: the OpenBot server, Caddy in front of it for HTTPS, and one
Docker container per agent. People sign in with an invite link and a password,
in a browser or in the desktop app pointed at your server's address.

If your server runs NixOS, skip to [NixOS](#nixos).

- [What you need](#what-you-need)
- [1. Prepare the server](#1-prepare-the-server)
- [2. Point a domain at it](#2-point-a-domain-at-it)
- [3. Get OpenBot and configure it](#3-get-openbot-and-configure-it)
- [4. Get the agent runtime image](#4-get-the-agent-runtime-image)
- [5. Start it](#5-start-it)
- [6. First sign-in](#6-first-sign-in)
- [7. Invite your team](#7-invite-your-team)
- [8. Add the Anthropic API key](#8-add-the-anthropic-api-key)
- [The Docker socket](#the-docker-socket)
- [Updates](#updates)
- [Backups](#backups)
- [Phone calls](#phone-calls)
- [Troubleshooting](#troubleshooting)
- [NixOS](#nixos)
- [Without Docker Compose](#without-docker-compose)

## What you need

- A VPS with **2 or more vCPUs and 4 GB of RAM or more**, running a current
  Linux distribution (Debian 12, Ubuntu 24.04 or similar), x86-64 or ARM64.
  Each agent's container can run a full Linux desktop with a browser and is
  limited by default to 4 GB of memory and 2 CPUs, so add memory if several
  agents will work at the same time. The agent image is large; leave tens of
  gigabytes of disk free.
- A domain or subdomain you control, for example `chat.example.com`.
- An Anthropic Console API key ([platform.claude.com](https://platform.claude.com/settings/keys)).
  Claude subscriptions (Pro, Max) can't be shared with other people through a
  third-party app, so a team workspace uses an API key. Usage is billed to the
  Console account and metered per person and agent on OpenBot's Usage page.
- Ports 80 and 443 open to the internet (Caddy uses port 80 to get the
  certificate and to redirect to HTTPS).

## 1. Prepare the server

Log in as a user with `sudo` and install Docker Engine with the Compose plugin.
On Debian and Ubuntu, Docker's convenience script does both:

```sh
curl -fsSL https://get.docker.com | sudo sh
docker compose version     # should print v2 or newer
```

(Or follow [Docker's install guide](https://docs.docker.com/engine/install/)
for your distribution.) Also install `git` if it isn't there.

If you use a firewall, allow 80/tcp, 443/tcp and 443/udp. Note that ports
published by Docker bypass `ufw` rules; the Compose file only publishes Caddy's
ports, and the OpenBot server itself is not published.

## 2. Point a domain at it

Create a DNS `A` record (and `AAAA` if the server has IPv6) for your domain
pointing at the server's public IP address. Check it before you continue:

```sh
dig +short chat.example.com
```

Caddy can only get a certificate once the name resolves to this server.

## 3. Get OpenBot and configure it

```sh
git clone https://github.com/mixutin/OpenBot.git
cd OpenBot/deploy
cp .env.example .env
nano .env
```

Set at least:

| Variable | Value |
| --- | --- |
| `OPENBOT_DOMAIN` | Your domain, e.g. `chat.example.com`. |
| `OPENBOT_PUBLIC_URL` | Leave empty to use `https://<OPENBOT_DOMAIN>`. Set it only if people reach the server at a different address. It is used in invite links, the WebSocket origin check and phone webhooks. |
| `DOCKER_GID` | The group id of the Docker socket: run `stat -c %g /var/run/docker.sock`. |
| `ANTHROPIC_API_KEY` | Optional. You can paste the key in Settings after signing in instead (see step 8). |

`.env.example` lists the other settings (image names, per-agent memory and CPU
limits, log level). `deploy/.env` holds secrets: don't commit it (the
repository's `.gitignore` already ignores it) and keep it readable only by you
(`chmod 600 .env`).

The files in `deploy/`:

| File | What it does |
| --- | --- |
| `docker-compose.yml` | Two services: `openbot` (the server, data in the `openbot_data` volume) and `caddy` (HTTPS on ports 80 and 443). |
| `Caddyfile` | Proxies your domain to the server, including WebSockets (chat, agent desktops, phone audio). |
| `.env.example` | Template for `.env`. |
| `Dockerfile.server` | Builds the server image from this checkout (only used if you build it yourself). |

## 4. Get the agent runtime image

Each agent gets its own container from the agent runtime image: a Linux desktop
with a browser, developer tools and Claude Code. Choose one:

- **Build it on the server** (the default in `.env`, `openbot/agent-runtime:latest`).
  From the repository root:

  ```sh
  cd ..                # back to the OpenBot folder
  runtime/build.sh
  cd deploy
  ```

  This takes several minutes. See [runtime/README.md](../runtime/README.md)
  for what is inside and how to pin the Claude Code version.

- **Use the prebuilt image.** Set this in `.env`:

  ```sh
  OPENBOT_RUNTIME_IMAGE=ghcr.io/mixutin/openbot-agent-runtime:latest
  ```

  The server downloads it the first time an agent needs it (the first reply
  then takes a while), or download it now with
  `docker pull ghcr.io/mixutin/openbot-agent-runtime:latest`.

## 5. Start it

From `deploy/`:

```sh
docker compose up -d
docker compose logs -f
```

This downloads the server image (`ghcr.io/mixutin/openbot-server:latest`) and
Caddy, starts both, and Caddy requests a certificate for your domain. When the
log shows the server running and Caddy has obtained the certificate, press
Ctrl+C to stop following the logs (the services keep running).

To build the server from this checkout instead of downloading it, set
`OPENBOT_SERVER_IMAGE=openbot-server:local` in `.env` and run
`docker compose up -d --build`.

Check the server's view of its setup:

```sh
docker compose exec openbot openbot-server doctor
```

It checks Node.js, the data folder, the mode, the API key and Docker. "Docker
is reachable" means agents will get containers. If it says Docker isn't
reachable, `DOCKER_GID` is probably wrong (see [Troubleshooting](#troubleshooting)).

## 6. First sign-in

Open `https://<your domain>` right away. The first visit shows a setup form:
the account you create there becomes the workspace **owner**. Setup is only
offered while the workspace has no accounts, so anyone who opens the address
before you could claim it. If you can't do it immediately, create the owner
from the command line instead and the setup form is never offered:

```sh
docker compose exec openbot openbot-server create-owner --email you@example.com --name "Your Name"
```

It prints a one-time password; sign in with it and change it in your profile.

The setup form also names the workspace and creates a `#general` channel and an
agent called OpenBot, with a direct chat open to it. An owner created from the
command line starts with an empty workspace, and you create channels and
agents yourself.

## 7. Invite your team

On the **People** page, create an invite link (member or admin) and send it to
the person. Each link works once and expires after 7 days. Opening it lets them
pick a name and password. From the server's shell:

```sh
docker compose exec openbot openbot-server invite --role member
```

People can use OpenBot in a browser at your address, or in the desktop app:
on first start choose "Connect to my organization's server" and enter the
address.

If someone forgets their password, the owner can run
`docker compose exec openbot openbot-server reset-password --email them@example.com`.

## 8. Add the Anthropic API key

As the owner (or an admin), open **Settings** and paste the key under
**Anthropic API key**. It is stored encrypted in the database with the server
secret and is never shown again or sent to agents: agents reach the Anthropic
API only through the server's `/llm` relay, with short-lived per-run tokens.

If `ANTHROPIC_API_KEY` is set in `.env`, that key is used instead of the one in
Settings.

## The Docker socket

The Compose file mounts the host's Docker socket into the OpenBot server
container:

```yaml
- /var/run/docker.sock:/var/run/docker.sock
```

**Why it is needed.** OpenBot gives every agent its own container, and it
creates, starts, stops and deletes those containers on demand (when an agent is
created, used, reset or deleted). It does that through the Docker API, and on a
standard Docker host the socket is that API.

**What it means for security.** Access to the Docker socket is equivalent to
root on the host: anything that can talk to it can start a container that
mounts the host's filesystem. So the OpenBot server process effectively has
root on the server. Mounting the socket read-only (`:ro`) doesn't change that,
because it limits file operations on the socket, not API calls. In practice:

- Treat the server as trusted infrastructure: keep the image updated and
  don't run other untrusted services on the same host.
- **Agents never get the socket.** Agent containers have no access to the
  Docker socket or any host folder, run as an unprivileged user with every
  Linux capability dropped and `no-new-privileges`, and have memory, CPU and
  process limits. Their work folder is a Docker volume per agent.
- The server container itself runs as the unprivileged `node` user; the
  `group_add` entry (`DOCKER_GID`) gives it the socket and nothing else.
- To reduce the risk further, run Docker in
  [rootless mode](https://docs.docker.com/engine/security/rootless/) and mount
  its socket instead (for example `/run/user/1000/docker.sock` in place of
  `/var/run/docker.sock`), or put a Docker API proxy in between that only allows
  the container, volume, network, image and exec calls OpenBot uses.

**How agents reach the server.** The server creates a Docker network called
`openbot-agents` for agent containers. When it runs in a container itself, it
joins that network on its own (it finds its container by its hostname, so don't
set `hostname:` in the Compose file) and tells agents to use its address there
for the `/llm` relay. It reaches agent desktops over the same network. The
network is not declared in `docker-compose.yml` on purpose, so that
`docker compose down` doesn't try to remove it while agent containers use it.

## Updates

Prebuilt images (the default):

```sh
cd OpenBot && git pull       # newer Compose file and docs
cd deploy
docker compose pull
docker compose up -d
```

Built from source (`OPENBOT_SERVER_IMAGE=openbot-server:local`):

```sh
cd OpenBot && git pull
cd deploy
docker compose up -d --build
```

The database is migrated on start. Image tags: `latest` is the newest full
release, `edge` the newest build of the default branch, and every release also
has its own version tag (see [releasing.md](releasing.md)). To stay on one
version, set `OPENBOT_SERVER_IMAGE=ghcr.io/mixutin/openbot-server:<version>`.

**Agent runtime image.** Existing agent containers keep the image they were
created from. After rebuilding it (`runtime/build.sh`) or pulling a newer one
(`docker pull ghcr.io/mixutin/openbot-agent-runtime:latest`), remove the agent
containers; the server recreates each one from the new image the next time the
agent works. Their volumes, and so their files, are kept:

```sh
docker ps -aq --filter label=openbot.agent | xargs -r docker rm -f
```

(Don't use **Reset** in an agent's settings for this: reset also deletes the
agent's files.)

## Backups

Everything the server knows is in the `openbot_data` volume (mounted at
`/data`):

- `openbot.db`: the SQLite database (people, channels, messages, agents,
  settings, usage).
- `secret.key`: the server secret. Stored secrets (the Anthropic API key,
  connector bot tokens, phone credentials) are encrypted with a key derived
  from it. **If you lose `secret.key`, those secrets can't be decrypted**, even
  with the database: you would have to enter them all again. Keep it with the
  database backup, and keep the backup private.

Back up with a short stop so the database file is consistent:

```sh
cd OpenBot/deploy
docker compose stop openbot
docker run --rm -v openbot_data:/data:ro -v "$PWD":/backup debian:bookworm-slim \
  tar czf /backup/openbot-data-$(date +%F).tar.gz -C /data .
docker compose start openbot
```

Copy the archive off the server. To restore it onto a fresh server, before the
first `docker compose up`:

```sh
docker volume create openbot_data
docker run --rm -v openbot_data:/data -v "$PWD":/backup debian:bookworm-slim \
  sh -c 'tar xzf /backup/openbot-data-2026-01-31.tar.gz -C /data && chown -R 1000:1000 /data'
```

(`1000` is the `node` user the server image runs as.)

Agents' own files live in separate volumes named
`openbot-agent-<agent id>-home`. Back them up the same way if the agents keep
work there that isn't stored elsewhere (for example in a Git repository).

## Phone calls

Agents can phone members through Twilio (see [phone.md](phone.md)). Twilio has
to reach the server over public HTTPS, which this setup provides. The phone
settings show the exact webhook addresses; the voice webhook is
`https://<your domain>/api/phone/twilio/voice`. They are built from
`OPENBOT_PUBLIC_URL`, so if you change the domain, update the number's webhook
in the Twilio console too.

## Troubleshooting

- **No certificate / browser warning.** `docker compose logs caddy`. Usually the
  DNS record doesn't point at this server yet, or ports 80/443 are blocked.
- **"Docker isn't reachable" in `doctor`, agents fall back or fail to start.**
  `DOCKER_GID` doesn't match the socket's group. Compare
  `stat -c %g /var/run/docker.sock` with `.env`, fix it, then
  `docker compose up -d`.
- **"The agent runtime image ... isn't on this computer and couldn't be
  downloaded".** Build it with `runtime/build.sh`, or set
  `OPENBOT_RUNTIME_IMAGE` to the prebuilt image (step 4).
- **Invite links show the wrong address.** Set `OPENBOT_PUBLIC_URL` (or fix
  `OPENBOT_DOMAIN`) and `docker compose up -d`.
- **Agents say no Anthropic API key is set up.** Add the key in Settings (step 8).
- **See what an agent container is doing.** `docker ps --filter label=openbot.agent`
  and `docker logs openbot-agent-<agent id>`.

## NixOS

On NixOS, use the module instead of Docker Compose: `services.openbot` runs the
server as a hardened systemd service, `services.openbot.docker.enable` gives it
Docker for agent containers, and the guide shows a Caddy configuration for
HTTPS. See [nixos.md: A team server with services.openbot](nixos.md#a-team-server-with-servicesopenbot).

## Without Docker Compose

The server also runs from the portable server bundle
(`openbot-server-<version>.tar.gz` on
[GitHub Releases](https://github.com/mixutin/OpenBot/releases)), which needs
Node.js 22.13 or newer (24 LTS recommended). A minimal systemd service, with the
bundle unpacked in `/opt/openbot` and a dedicated user that is in the `docker`
group (root-equivalent, as above):

```ini
# /etc/systemd/system/openbot.service
[Unit]
Description=OpenBot server
After=network-online.target docker.service
Wants=network-online.target

[Service]
User=openbot
ExecStart=/opt/openbot/openbot-server start --mode enterprise --host 127.0.0.1 --port 7420 --data-dir /var/lib/openbot
Environment=OPENBOT_PUBLIC_URL=https://chat.example.com
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```sh
sudo useradd --system --groups docker --home-dir /var/lib/openbot --create-home openbot
sudo systemctl daemon-reload
sudo systemctl enable --now openbot
journalctl -u openbot -f
```

Put a reverse proxy with HTTPS in front of `127.0.0.1:7420` (the `Caddyfile`
here works with `reverse_proxy 127.0.0.1:7420`). The same `openbot-server`
commands (`doctor`, `create-owner`, `invite`, `reset-password`) work with
`--data-dir /var/lib/openbot`, run as the `openbot` user.
