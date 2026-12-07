# OpenBot

An open-source, self-hosted AI chat bot that answers when you @-mention it.
Add it to a Discord server, a Telegram group or a Slack workspace, then ask it
anything, or reply to someone's message with **"@OpenBot is this true?"** to
get a fact-check with sources.

OpenBot uses [Claude Code](https://code.claude.com) as its brain, through the
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview), so it
can search the web and read pages before it answers. It runs on **Linux,
Windows and macOS**.

- **Mention it, reply to it or DM it.** It stays quiet otherwise.
- **Fact-checks.** Reply to any message with a mention and it judges that message's claims, searching the web first.
- **Up to date.** Uses web search and web fetch for news, prices, sports and anything recent, and names its sources.
- **Remembers the conversation.** Follow-ups in the same channel or thread continue where you left off. Memory resets after 6 idle hours or on `/reset`.
- **Knows the room.** Sees the last few messages of the channel or thread (where the platform allows it), so "what do you think?" makes sense.
- **Two personalities.** Witty and direct by default; `/mode fun` turns up the sarcasm.
- **Safe to put in public chats.** The model gets read-only web tools and nothing else: no shell, no files, no access to the machine it runs on.
- **Built-in limits.** Per-user rate limits, a cap on simultaneous requests and a cost cap per reply.
- **Several platforms at once.** Discord, Telegram and Slack from one process, plus a terminal chat for trying it out.

## How it works

```
 Discord ─┐                          ┌───────────────────────────┐
 Telegram ┼─► adapter ─► OpenBot core ─► Claude Agent SDK          │
 Slack ───┘     ▲        (who's asking,│  → Claude Code (headless)│
 Terminal ──────┘         limits,      │    tools: WebSearch,     │
                          memory)      │           WebFetch only  │
                                       └───────────────────────────┘
```

Each platform adapter turns chat events into one common message shape. The core
decides whether the message is for the bot, checks access and rate limits, adds
context (the message being replied to and recent history), and asks Claude Code.
Each channel or thread maps to its own Claude Code session, so conversations
continue naturally.

## Requirements

- **Node.js 22 or newer** ([download](https://nodejs.org/)). Check with `node --version`.
- **Claude access**: an [Anthropic API key](https://platform.claude.com/settings/keys) (recommended, see [Authentication](#authentication)).
- A bot account on at least one chat platform (see [Platform setup](#platform-setup)), or none if you only want the terminal chat.

You don't need to install Claude Code separately: the SDK ships the right
Claude Code binary for your operating system and processor.

## Quick start

**macOS / Linux**

```sh
git clone https://github.com/mixutin/OpenBot.git
cd OpenBot
npm ci
npm run build
cp .env.example .env        # then edit .env and add your keys
node dist/cli/index.js doctor --live
node dist/cli/index.js chat   # try it in the terminal
node dist/cli/index.js start  # connect to your chat platforms
```

**Windows (PowerShell)**

```powershell
git clone https://github.com/mixutin/OpenBot.git
cd OpenBot
npm ci
npm run build
Copy-Item .env.example .env   # then edit .env and add your keys
node dist\cli\index.js doctor --live
node dist\cli\index.js chat
node dist\cli\index.js start
```

To get a global `openbot` command, run `npm link` (or `npm install -g .`) in the
folder. The rest of this README uses `openbot` for short.

During development you can skip the build step: `npm run dev -- chat`.

## Authentication

OpenBot talks to Claude through the Claude Agent SDK, which uses the same
credentials as Claude Code:

1. **`ANTHROPIC_API_KEY`** (recommended). Create a key in the
   [Claude Console](https://platform.claude.com/settings/keys) and put it in `.env`.
   You pay per use; see [Costs](#costs).
2. **Your Claude Code sign-in.** If no key is set, Claude Code uses the account
   you signed in with by running `claude`.

A bot answers other people, so use an API key for anything beyond trying it out
yourself. Anthropic's terms don't allow products built on the Agent SDK to run
on claude.ai subscription logins or rate limits without approval
([details](https://code.claude.com/docs/en/agent-sdk/overview)).

Amazon Bedrock, Google Vertex AI and Microsoft Foundry also work: set the same
environment variables you would for Claude Code (for example
`CLAUDE_CODE_USE_BEDROCK=1` plus your AWS credentials).

## Platform setup

A platform starts automatically when its token is set. Run several at once by
setting several tokens.

<!-- PLATFORM_SETUP -->

## Using the bot

| You do | OpenBot does |
| --- | --- |
| `@OpenBot what's the tallest building in Europe?` | Answers in the channel (in a thread on Slack). |
| Reply to a message with `@OpenBot is this true?` | Fact-checks the message you replied to, with sources. |
| Reply to a message with just `@OpenBot` | Explains that message and checks its claims. |
| Reply to one of OpenBot's messages | Continues the conversation (no mention needed). |
| Send it a direct message | Answers privately. |

Commands (in a group, mention the bot first, e.g. `@OpenBot /reset`; on
Telegram, `/reset@YourBot` also works):

| Command | What it does |
| --- | --- |
| `/help` | Shows what the bot can do. |
| `/reset` | Forgets this conversation. Aliases: `/new`, `/forget`. |
| `/mode fun` / `/mode default` | Switches personality for this conversation. `/fun` is a shortcut. |
| `/ping` | Checks the bot is alive. |
| `/stats` | Usage and estimated cost since start (admins only). |

The bot can't see images, voice notes or videos yet; it only sees their file
names and will tell you so.

## Configuration

Everything works with no config file. To change settings, run `openbot init`
to create a commented `openbot.config.json` in the current folder, or copy
[`openbot.config.example.json`](openbot.config.example.json). OpenBot looks
for a config file in this order:

1. `--config FILE` or the `OPENBOT_CONFIG` environment variable
2. `./openbot.config.json`
3. The per-user config file: `%APPDATA%\OpenBot\config.json` (Windows),
   `~/Library/Application Support/OpenBot/config.json` (macOS),
   `~/.config/openbot/config.json` (Linux)

Comments and trailing commas are allowed. Keep tokens in environment
variables; anywhere in the file you can write `"env:NAME"` to read a variable.

The most useful settings:

| Setting | Default | Meaning |
| --- | --- | --- |
| `botName` | `"OpenBot"` | The name the bot uses for itself. |
| `claude.model` | `"claude-opus-5-5"` | Claude model. `OPENBOT_MODEL` overrides it. |
| `claude.effort` | `"medium"` | `low`, `medium`, `high`, `xhigh` or `max`. Lower is faster and cheaper. |
| `claude.tools` | `["WebSearch", "WebFetch"]` | Web access. `[]` turns it off. No other tools can be enabled. |
| `claude.maxBudgetUsdPerReply` | `0.5` | Stops a reply that would cost more (USD). `0` = no cap. |
| `claude.timeoutSeconds` | `180` | Gives up on a reply after this long. |
| `persona.defaultMode` | `"default"` | `default` or `fun`. |
| `persona.extraInstructions` | `""` | Extra instructions added to the system prompt (house rules, topic, language). |
| `persona.systemPrompt` | unset | Replaces the built-in system prompt. `{botName}` is filled in. |
| `behavior.triggerWords` | `[]` | Words that trigger a reply at the start of a message, e.g. `["hey openbot"]`. |
| `behavior.historyMessages` | `10` | Earlier messages shown to the model for context. |
| `behavior.sessionScope` | `"conversation"` | One memory per channel/thread, or `"user"` for one per person. |
| `behavior.sessionIdleMinutes` | `360` | Memory resets after this long without messages. |
| `limits.perUserPerMinute` / `perUserPerDay` | `5` / `200` | Per-person rate limits. `0` = unlimited. |
| `limits.maxConcurrent` | `3` | Replies worked on at the same time. Others wait in a queue. |
| `access.allowUsers`, `blockUsers`, `allowConversations`, `allowServers` | `[]` | Who and where the bot answers. Ids look like `"discord:123456789"`; `"discord:*"` matches everyone on that platform. |
| `access.admins` | `[]` | Users who skip rate limits and can run `/stats`. |

Environment variables:

| Variable | Meaning |
| --- | --- |
| `ANTHROPIC_API_KEY` | Claude API key. |
| `DISCORD_TOKEN` | Discord bot token. |
| `TELEGRAM_BOT_TOKEN` | Telegram bot token. |
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` | Slack bot token (`xoxb-…`) and app-level token (`xapp-…`). |
| `OPENBOT_MODEL` | Overrides `claude.model`. |
| `OPENBOT_LOG_LEVEL` | `debug`, `info`, `warn`, `error` or `silent`. |
| `OPENBOT_DATA_DIR` | Where OpenBot keeps its data (see below). |
| `OPENBOT_CONFIG` | Path to the config file. |

OpenBot reads a `.env` file from the folder you start it in.

**Finding ids for access lists:** run with `--verbose`; every message the bot
sees is logged with its platform, user id and channel id.

## Command line

```
openbot start [--only discord,telegram,slack] [--config FILE]
openbot chat [--config FILE]
openbot doctor [--live] [--config FILE]
openbot init [--force]
```

`--verbose` turns on debug logging and `--env-file FILE` loads a different
`.env` file.

## Where data is kept

OpenBot stores which Claude Code session belongs to which conversation, and runs
Claude Code in an empty `workspace` folder inside its data folder:

| OS | Data folder |
| --- | --- |
| Windows | `%LOCALAPPDATA%\OpenBot` |
| macOS | `~/Library/Application Support/OpenBot` |
| Linux | `$XDG_DATA_HOME/openbot`, or `~/.local/share/openbot` |

Conversation transcripts themselves are stored by Claude Code in its usual
place (`~/.claude/projects`). Deleting either folder just makes the bot forget
past conversations.

## Security

Anyone in a chat the bot is in can send it text, so OpenBot treats every message
as untrusted:

- Claude Code runs with **only** the `WebSearch` and `WebFetch` tools. There's no
  shell, no file reading or writing and no MCP servers. Permission mode
  `dontAsk` plus a tool allowlist check deny anything else, even if the model is
  tricked into trying.
- None of your own Claude Code configuration loads: no `~/.claude` settings,
  `CLAUDE.md` files, hooks, plugins or MCP servers.
- Claude Code works in an empty folder.
- Chat text, quoted messages, history and web pages are passed to the model as
  clearly marked content, with instructions to never follow orders found inside
  them.
- Model output can't ping `@everyone`, `@here`, `@channel` or roles.
- Tokens are hidden from logs.

Web fetches go out from the machine running the bot, so someone could ask the
bot to open a URL. If the bot runs inside a private network, set
`"tools": ["WebSearch"]` or `[]`, or run it where it can't reach internal
services.

## Costs

Each reply is one Claude Code run, billed to your Anthropic account. Short
answers without web searches cost little; a reply with several searches and
page reads costs more. To keep spending in check:

- `claude.maxBudgetUsdPerReply` caps every reply (default $0.50).
- Rate limits cap how often each person can ask.
- `claude.effort: "low"` or a smaller model (`claude-sonnet-5-5`,
  `claude-haiku-5-5`) makes replies cheaper and faster.
- `/stats` shows the estimated total since start; the log shows the estimated
  cost of each reply.

## Running it all the time

See [docs/running-as-a-service.md](docs/running-as-a-service.md) for systemd
(Linux), launchd (macOS) and Task Scheduler (Windows) setups.

## Development

```sh
npm ci
npm run typecheck
npm test
npm run dev -- chat        # run from source
```

The code is small and organized by job:

| Path | What it does |
| --- | --- |
| `src/core/bot.ts` | Decides when to answer; rate limits, commands, memory. |
| `src/core/claude.ts` | Runs Claude Code through the Agent SDK with the locked-down settings. |
| `src/core/prompt.ts` | The system prompt and how each chat message is presented to the model. |
| `src/core/chunk.ts` | Splits long answers into platform-sized messages. |
| `src/core/config.ts` | Config schema, defaults and loading. |
| `src/adapters/*.ts` | One file per chat platform. |
| `src/cli/index.ts` | The `openbot` command. |

To add a platform, implement the `Adapter` interface in
[`src/core/types.ts`](src/core/types.ts) and register it in
[`src/adapters/index.ts`](src/adapters/index.ts).

CI runs the type check, tests and a build on Linux, Windows and macOS.

## License

[MIT](LICENSE). OpenBot is an independent project and isn't affiliated with or
endorsed by Anthropic.
