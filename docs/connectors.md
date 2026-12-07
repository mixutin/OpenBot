# Connectors: talk to an agent from Discord, Telegram or Slack

Every agent can have its own bots in outside chat apps, so people who are not
in the workspace (or who just prefer those apps) can talk to it there. Each
bot answers as that agent: same personality, same environment and tools,
through Claude Code. Conversations are kept per platform, channel/chat and
thread, so a follow-up continues where the last answer left off.

Connectors are managed in the agent's settings in OpenBot (only by the agent's
owner or a workspace admin), or through the API (see the end of this page).
Tokens are stored encrypted and are never shown again after you save them.

> **Think about who can reach the bot.** Anyone who can message the bot can ask
> the agent to use its tools: shell, files, browser, desktop. If the agent has
> those, lock the bot to yourself or a few trusted people (see
> [Lock a bot to specific people](#lock-a-bot-to-specific-people)).

## When the bot answers

- **Direct messages**: always (to people who are allowed, see below).
- **Group channels**: when someone @-mentions the bot, replies to one of its
  messages, or writes in a thread the bot is already answering in. Turn off
  **Only answer when mentioned** (`requireMention: false`) to have it answer
  every message in the channels it may use (pair that with a channel list).
- Messages from other bots are always ignored.
- The bot shows a typing indicator while the agent works (on Slack: an 👀
  reaction on your message). Long answers are split to fit the platform.
- It sees a few earlier messages of the channel as context (Discord and
  Slack; Telegram bots can't read history) and the message you replied to.
- Limits: each person can send 6 messages a minute and 300 a day to one bot;
  one bot works on up to 3 answers at once and queues 20 more.

The connector's status line says what is going on: **Connecting**,
**Connected** (with the bot's name; for Discord also an invite link), or
**Error** with what to fix, e.g. "Discord rejected the token" or "Message
Content intent is disabled — turn it on in the Discord developer portal".

## Discord

1. Open the [Discord developer portal](https://discord.com/developers/applications)
   and click **New Application**. Give it the agent's name.
2. Go to **Bot**:
   - Click **Reset Token** and copy the token. Paste it into the connector in OpenBot.
   - Under **Privileged Gateway Intents**, turn on **Message Content Intent**.
     Without it Discord refuses the connection.
   - Optional: turn off **Public Bot** so only you can add it to servers.
3. Invite the bot to your server. After the connector connects, its status line
   shows a ready-made invite link. Or build it yourself under **OAuth2 → URL
   Generator**: scope **bot**, permissions **View Channels**, **Send
   Messages**, **Send Messages in Threads**, **Read Message History** and
   **Add Reactions**. That is:

   ```
   https://discord.com/oauth2/authorize?client_id=<APPLICATION_ID>&scope=bot&permissions=274877975616
   ```

   `<APPLICATION_ID>` is on the app's **General Information** page.
4. People who share a server with the bot can DM it.

## Telegram

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and
   follow the steps. BotFather gives you a token like `123456789:AAE…`. Paste it
   into the connector.
2. DM the bot, or add it to a group and mention it (`@your_bot what's…`).
3. Groups: with Telegram's **privacy mode** on (the default) the bot only
   receives messages that mention it, reply to it or are commands, which is
   exactly what it answers by default. If you turn off **Only answer when
   mentioned**, also send `/setprivacy` to BotFather, pick the bot, choose
   **Disable**, and re-add the bot to the group.
4. Only one program can receive a bot's messages. If the status says another
   program is already receiving them, stop that program (or remove its webhook).

## Slack

The Slack connector uses **Socket Mode**, so your server needs no public URL.

1. Go to [api.slack.com/apps](https://api.slack.com/apps) → **Create New App** →
   **From an app manifest**, pick your workspace and paste this (change the
   names):

   ```yaml
   display_information:
     name: Helper
   features:
     bot_user:
       display_name: Helper
       always_online: true
     app_home:
       messages_tab_enabled: true
       messages_tab_read_only_enabled: false
   oauth_config:
     scopes:
       bot:
         - channels:history
         - groups:history
         - im:history
         - mpim:history
         - chat:write
         - reactions:write
         - users:read
   settings:
     event_subscriptions:
       bot_events:
         - message.channels
         - message.groups
         - message.im
         - message.mpim
     socket_mode_enabled: true
     org_deploy_enabled: false
     token_rotation_enabled: false
   ```

2. **Basic Information → App-Level Tokens → Generate Token and Scopes**: add the
   `connections:write` scope and copy the token (`xapp-…`). This is the
   **app-level token**.
3. **Install App** (or **OAuth & Permissions**) → **Install to Workspace**, then
   copy the **Bot User OAuth Token** (`xoxb-…`). This is the **bot token**.
4. Paste both tokens into the connector.
5. Invite the bot to channels with `/invite @Helper`, or DM it from its **Messages** tab.

In channels the bot answers in a thread under your message; keep talking in
that thread without mentioning it again.

## Lock a bot to specific people

Fill in **Allowed people** (`allowedUserIds`) with one or more platform user
IDs. Then the bot ignores everyone else: their messages never reach the agent.
Someone who isn't on the list and DMs the bot gets one short "This bot is
private" reply (at most every few hours); in channels they get nothing. Leave
the list empty to let everyone in the allowed channels talk to it.

You can paste IDs separated by commas, spaces or new lines. Duplicates and
extra spaces are removed, and IDs are checked when you save.

**Find your Discord user ID**

1. In Discord, open **User Settings → Advanced** and turn on **Developer Mode**.
2. Right-click your name (in a member list or on one of your messages), or
   click your avatar, and choose **Copy User ID**.
3. It's a number of 17-20 digits, like `123456789012345678`. Paste it into
   **Allowed people**. Add a few friends' IDs the same way to share the bot with them.

**Telegram**: user IDs are numbers like `123456789`. Message a bot such as
[@userinfobot](https://t.me/userinfobot) to see yours.

**Slack**: open a person's profile, click **⋮** and choose **Copy member ID**
(it starts with `U` or `W`, like `U012AB3CD`).

**Allowed channels** (`allowedChannelIds`) works the same way for group
channels: Discord channel IDs (right-click a channel → **Copy Channel ID**;
threads of a listed channel are included), Telegram chat IDs (groups are
negative, like `-1001234567890`), Slack channel IDs (in the channel's details,
like `C012AB3CD`). DMs are not affected by the channel list; use **Allowed
people** to lock them.

## Pick the model

Each bot can use its own Claude model (**Model**, `model`), for example a
faster and cheaper one for a public community bot and the most capable one for
your private bot. Choose one of the listed models (`claude-opus-5-5`,
`claude-sonnet-5-5`, `claude-haiku-5-5`) or type any other Claude model id
that Claude Code accepts (anything of the form `claude-…`), so newer models
work without updating OpenBot. Leave it empty to use the agent's own model.

## API

All routes need a signed-in session; the agent's owner or an admin may use
them. State-changing requests send `X-Requested-With: openbot`.

| Method & path | Body | Returns |
| --- | --- | --- |
| `GET /api/agents/:id/connectors` | | `AgentConnector[]` |
| `POST /api/agents/:id/connectors` | `AgentConnectorInput` | `AgentConnector` (201) |
| `PATCH /api/agents/:id/connectors/:connectorId` | partial `AgentConnectorInput` | `AgentConnector` |
| `DELETE /api/agents/:id/connectors/:connectorId` | | `{ "ok": true }` |

```json
POST /api/agents/01J…/connectors
{
  "platform": "discord",
  "secrets": { "token": "…" },
  "config": {
    "allowedUserIds": ["123456789012345678", "223456789012345678"],
    "model": "claude-sonnet-5-5",
    "requireMention": true
  }
}
```

- `secrets`: Discord and Telegram take `{ token }`, Slack `{ botToken, appToken }`.
  They are write-only: responses only say `configured: true|false`. On PATCH, a
  key with a value replaces it, `""` removes it, keys left out stay.
- `config` on PATCH: fields you send replace the old ones; `null` (or `""`)
  clears a field. `allowedUserIds` / `allowedChannelIds` accept an array or a
  comma-separated string.
- `enabled: false` stops the bot without deleting it. Changing a connector
  restarts its bot. A connector can't change platform.
- Status changes are pushed over the realtime socket as
  `{ type: "connector.updated", connector }` to the agent's owner and admins.
