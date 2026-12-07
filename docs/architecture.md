# OpenBot architecture

OpenBot is a workspace where people and teams of AI agents ("AI employees")
chat and work together, Slack-style. Agents are powered by Claude through the
Claude Agent SDK (Claude Code as a library) and each one works in its own
isolated environment.

## Modes

| | Individual mode | Enterprise mode |
| --- | --- | --- |
| Who | One person on their own PC | A team or company |
| Where the server runs | Inside the desktop app, on `127.0.0.1` | On a VPS (Docker Compose + HTTPS) |
| Sign-in | None: the desktop app passes a one-time launch token | Invite link + password; first user becomes owner |
| Agent runtimes | Docker container (default, full desktop, can't touch the PC), local sandboxed folder, or opt-in **full access** to the PC (with optional sudo) | Docker containers (full desktop) |
| Clients | Desktop app | Desktop app (pointed at the server URL) or any browser |

Both modes run the same server code. `mode` only changes sign-in, defaults
and which features are offered.

## Repository layout

```
packages/shared   @openbot/shared   Types and constants used by every app (API DTOs, realtime events, DEFAULT_MODEL).
apps/server       @openbot/server   Fastify HTTP + WebSocket server, SQLite, agents, runtimes, LLM proxy, phone, connectors.
apps/web          @openbot/web      React + Vite single-page app. The server serves its build.
apps/desktop      @openbot/desktop  Electron shell: starts a local server (individual) or opens a remote URL (enterprise).
runtime/          Agent workspace image: Linux desktop, browser, Claude Code, the desktop-control MCP server.
deploy/           Docker Compose, Caddy (HTTPS) and an install script for a VPS.
nix/ + flake.nix  Nix flake: packages (desktop app, server), NixOS module (services.openbot, programs.openbot).
.github/workflows CI on Linux/Windows/macOS; every push publishes a pre-release with desktop installers and server bundles.
```

## Server modules (`apps/server/src`)

```
index.ts           startServer(options): used by the CLI and the desktop app.
cli/               `openbot` command: start, doctor, init, create-owner, reset-password.
lib/               logger, paths, ids, config (zod), errors.
db/                SQLite (node:sqlite) wrapper, schema + migrations, typed query helpers.
auth/              scrypt passwords, session cookies, invites, local launch tokens, request guards.
http/              Route modules (one per resource) + static web app serving.
realtime/          WebSocket hub: per-user sockets, channel fan-out, typing, presence.
chat/              Channels, DMs, group chats, membership, messages, mentions, read state.
agents/            Agent records, personality/system prompt, orchestrator (who answers, hop limits),
                   runner (Agent SDK query, streaming, activity), approvals, openbot MCP tools.
runtime/           Runtime interface; DockerRuntime (one container per agent, desktop, noVNC) and
                   LocalRuntime (folder per agent on the host, Claude Code sandbox, approvals).
llm/               Anthropic API proxy: injects the API key, meters usage per agent and person.
phone/             Telephony provider integration: outbound calls, voice conversations, webhooks.
connectors/        Discord, Telegram, Slack and terminal bridges: route outside chats to an agent.
```

## Data model (SQLite)

All ids are 26-char time-sortable strings (`newId()`), so ordering by id is ordering by time.

- `settings(key PK, value JSON)`: workspace name, default model, phone settings, Anthropic key (encrypted at rest with the server secret).
- `users(id, email UNIQUE, name, handle UNIQUE, password_hash, role owner|admin|member, title, phone, avatar_color, created_at, disabled_at)`
- `auth_sessions(id PK = sha256(token), user_id, created_at, expires_at, last_seen_at, user_agent)`
- `invites(id PK = sha256(token), email NULL, role, created_by, created_at, expires_at, accepted_at, accepted_by)`
- `agents(id, name, handle UNIQUE, title, avatar_color, owner_id, visibility private|workspace, model, effort, instructions, runtime docker|local, capabilities JSON, status, created_at, updated_at, deleted_at)`
- `agent_mcp_servers(id, agent_id, name, transport stdio|http|sse, config JSON, enabled, created_at)`
- `channels(id, kind channel|dm|group, name NULL, topic, is_private, created_by, created_at, archived_at, member_key NULL UNIQUE)`: `member_key` = sorted member list for dm/group de-duplication.
- `channel_members(channel_id, member_type user|agent, member_id, role, joined_at, last_read_id, PRIMARY KEY(channel_id, member_type, member_id))`
- `messages(id, channel_id, thread_root_id NULL, author_type user|agent|system, author_id, text, status complete|streaming|error|stopped, metadata JSON, created_at, edited_at, deleted_at)`
- `agent_conversations(agent_id, channel_id, thread_root_id, claude_session_id, updated_at, PRIMARY KEY(agent_id, channel_id, thread_root_id))`: `thread_root_id` = '' for top level.
- `agent_runs(id, agent_id, channel_id, thread_root_id, trigger_message_id, reply_message_id, status, started_at, finished_at, cost_usd, error)`
- `usage_daily(day, user_id, agent_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, requests, PRIMARY KEY(day, user_id, agent_id, model))`: written by the LLM proxy; `user_id` = person who triggered the run.
- `approvals(id, agent_id, run_id, channel_id, tool, input JSON, status pending|allowed|denied|expired, decided_by, created_at, decided_at)`
- `agent_connectors(id, agent_id, platform discord|telegram|slack, enabled, config JSON (non-secret), secrets TEXT (encrypted JSON), status, created_at)`
- `user_secrets(user_id, kind sudo_password, ciphertext, created_at, updated_at, PRIMARY KEY(user_id, kind))`
- `phone_calls(id, agent_id, user_id, direction, number, status, reason, transcript JSON, started_at, ended_at, cost_usd, provider_call_id)`

## How agents answer

1. A message is posted (REST). It is stored, broadcast, and passed to the orchestrator.
2. The orchestrator picks agents that should answer:
   - in a DM with one agent: that agent;
   - otherwise agents @-mentioned in the text, or the agent being replied to in a thread;
   - an agent's message can mention other agents; such agent-to-agent hops are limited
     (`agentHopLimit`, default 4) per human message so agents can't loop forever.
3. For each agent, the runner serializes work per (agent, channel, thread), creates a placeholder
   reply (`status: streaming`), ensures the agent's runtime is up, and runs Claude Code:
   - resumes the Claude session for that (agent, channel, thread) if one exists;
   - streams text deltas as `message.stream` events and tool use as `agent.activity` events;
   - on finish stores the final text, cost and activity on the message (`status: complete`).
4. The run can be stopped from the UI (`POST /api/messages/:id/stop`).

### Agent environment

- **DockerRuntime** (default when Docker is available): one long-lived container per agent from the
  `openbot/agent-runtime` image, with a persistent volume for `/home/agent`. Nothing on the host
  changes; deleting an agent deletes its container and volume. The container runs a virtual
  desktop (Xvfb + window manager + browser) exposed through noVNC, which the server proxies to the
  web app behind authentication. Claude Code runs inside the container (`docker exec -i`, through
  the SDK's `spawnClaudeCodeProcess`), so its shell and file tools act only inside it. A
  desktop-control MCP server inside the container gives the agent screenshot, click, type, key and
  scroll tools (computer use). Containers run as a non-root user with dropped capabilities,
  memory/CPU/PID limits and no access to the Docker socket.
- **LocalRuntime, sandboxed** (individual mode without Docker): a folder per agent in the data folder.
  Claude Code runs on the host in that folder with its built-in sandbox where the OS supports it.
  Tools that would act outside the folder raise an approval card in the chat.
- **LocalRuntime, full access** (individual mode only, opt-in per agent with a clear warning): Claude Code
  runs on the host as the user with no sandbox, so it can do anything the user can. Optional **sudo**:
  the user enters their sudo password in a secure password card in the agent's direct chat (never a
  chat message, never sent to Claude). It is encrypted at rest (AES-256-GCM, key from the server
  secret; the OS keychain is used when available). Commands get `SUDO_ASKPASS` pointing to a small
  helper that asks the OpenBot server over an authenticated local channel; the server returns the
  password only for a live run of that agent and, if the user chose "ask each time", only after the
  user approves the approval card. Every sudo use appears in the work trail.

### Connectors (outside chats)

Each agent can be connected to outside chat apps so other people can talk to it there:
Discord (its own bot token), Telegram (bot token) and Slack (bot + app token). Tokens are stored
encrypted per agent. Messages arriving through a connector are answered by that agent using the same
runner (sessions keyed by platform + channel + thread), with the connector rate limits and access lists.

### Credentials

The Anthropic API key never enters an agent environment. Claude Code is pointed at the server's
LLM proxy (`ANTHROPIC_BASE_URL=<server>/llm`) with a per-agent token (`ANTHROPIC_AUTH_TOKEN`); the
proxy swaps it for the real key, forwards to the Anthropic API, and meters usage.

### Models

`DEFAULT_MODEL` is the latest Claude Opus (`claude-opus-5-5`). Agents can be set to another model.

## HTTP API (JSON, under `/api`)

Auth uses an http-only, SameSite=Lax session cookie. State-changing requests must send
`X-Requested-With: openbot` (CSRF guard). Errors: `{ error: { code, message } }` with a 4xx/5xx status.

| Method & path | Purpose |
| --- | --- |
| `GET /api/bootstrap` | `{ mode, workspaceName, setupRequired, user, features }` (no auth needed) |
| `POST /api/setup` | First-run owner creation (enterprise, only when no users exist) |
| `POST /api/auth/login`, `POST /api/auth/logout` | Password sign-in / sign-out |
| `GET /api/auth/local?token=` | Individual mode: exchange the launch token for a session cookie, redirect to `/` |
| `POST /api/invites`, `GET /api/invites`, `DELETE /api/invites/:id` | Admins create/list/revoke invite links |
| `GET /api/invites/token/:token`, `POST /api/invites/token/:token/accept` | Invite landing page + account creation |
| `GET /api/users`, `PATCH /api/users/me`, `PATCH /api/users/:id` | People directory, own profile, admin role changes |
| `GET /api/channels`, `POST /api/channels`, `GET /api/channels/browse` | My channels/DMs/groups (with unread counts), create, browse public channels |
| `PATCH /api/channels/:id`, `POST /api/channels/:id/members`, `DELETE /api/channels/:id/members/:type/:memberId`, `POST /api/channels/:id/join`, `POST /api/channels/:id/leave` | Channel management |
| `GET /api/channels/:id/messages?before=&limit=&thread=` | History (newest last) |
| `POST /api/channels/:id/messages` | `{ text, threadRootId? }` |
| `PATCH /api/messages/:id`, `DELETE /api/messages/:id`, `POST /api/messages/:id/stop` | Edit, delete, stop an agent's reply |
| `POST /api/channels/:id/read` | `{ messageId }` |
| `GET /api/agents`, `POST /api/agents`, `GET/PATCH/DELETE /api/agents/:id` | AI employees |
| `GET /api/agents/:id/runtime`, `POST /api/agents/:id/runtime/{start,stop,reset}` | Environment control |
| `GET/POST /api/agents/:id/mcp`, `PATCH/DELETE /api/agents/:id/mcp/:mcpId` | MCP connections |
| `GET /api/agents/:id/desktop` (WebSocket) | noVNC stream of the agent's desktop |
| `GET/POST /api/agents/:id/connectors`, `PATCH/DELETE /api/agents/:id/connectors/:connectorId` | Discord/Telegram/Slack bots for an agent |
| `PUT /api/me/sudo`, `DELETE /api/me/sudo`, `GET /api/me/sudo` | Store, remove or check (set/unset, policy) the sudo password (individual mode, full-access agents) |
| `POST /api/approvals/:id` | `{ decision: "allow" \| "deny" }` |
| `GET /api/usage?from=&to=` | Usage per day, person, agent, model |
| `GET /api/settings`, `PATCH /api/settings` | Workspace settings (admins); secrets are write-only |
| `POST /api/agents/:id/call` | Ask an agent to phone a member (test/manual) |
| `/api/phone/*` | Telephony provider webhooks and media WebSocket (provider-authenticated) |

## Realtime (`GET /api/ws`, WebSocket, cookie auth)

Server → client events (`{ type, ...payload }`), defined in `@openbot/shared`:
`hello`, `message.created`, `message.updated`, `message.deleted`, `message.stream`,
`agent.activity`, `agent.status`, `channel.created`, `channel.updated`, `channel.removed`,
`member.updated`, `typing`, `presence`, `approval.requested`, `approval.resolved`, `call.updated`.

Client → server: `typing { channelId }`, `ping`.
