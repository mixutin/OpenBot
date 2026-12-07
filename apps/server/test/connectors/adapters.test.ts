import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { GrammyError } from "grammy";
import { createAdapter } from "../../src/connectors/adapters/index.js";
import { contentMentionsBot, loginFailureHint, renderDiscordText, type MentionNames } from "../../src/connectors/adapters/discord.js";
import {
  markdownToSlack,
  mentionsUser,
  renderSlackText,
  slackFailureHint,
  toIncomingMessage as slackIncoming,
  type SlackMessageLike,
} from "../../src/connectors/adapters/slack.js";
import { markdownToTelegramHtml, stripBotMention, telegramFailureHint } from "../../src/connectors/adapters/telegram.js";
import { ConnectorError } from "../../src/connectors/types.js";
import { Logger } from "../../src/lib/logger.js";

const respond = { send: async () => {} };

describe("slack adapter helpers", () => {
  const BOT = "UBOT1234";

  test("renders Slack markup as readable text", () => {
    const names = new Map([["U0ALICE1", "Alice"]]);
    assert.equal(renderSlackText(`<@${BOT}> hi <@U0ALICE1>, see <#C0123|general>`, BOT, names), "hi @Alice, see #general");
    assert.equal(renderSlackText("check <https://example.com|this> &amp; <https://a.io>", BOT), "check this (https://example.com) & https://a.io");
    assert.equal(renderSlackText("<!here> 1 &lt; 2", BOT), "@here 1 < 2");
  });

  test("detects mentions of the bot", () => {
    assert.equal(mentionsUser(`hey <@${BOT}>`, BOT), true);
    assert.equal(mentionsUser(`hey <@${BOT}|helper>`, BOT), true);
    assert.equal(mentionsUser("hey <@U999>", BOT), false);
  });

  test("converts Markdown to mrkdwn", () => {
    assert.equal(markdownToSlack("**bold** and *it* and [link](https://x.io)"), "*bold* and _it_ and <https://x.io|link>");
    assert.equal(markdownToSlack("# Title\n- one\n- two"), "*Title*\n• one\n• two");
    assert.equal(markdownToSlack("a < b & c"), "a &lt; b &amp; c");
    assert.equal(markdownToSlack("```js\nif (a < b) **x**\n```"), "```\nif (a &lt; b) **x**\n```");
    assert.equal(markdownToSlack("use `**raw**` here"), "use `**raw**` here");
  });

  const base: SlackMessageLike = { type: "message", channel: "C0123", channel_type: "channel", user: "U0ALICE1", text: `<@${BOT}> hello`, ts: "1700000000.000100", team: "T1" };
  const ctx = { botUserId: BOT, authorName: "Alice", respond };

  test("a channel mention starts a thread conversation", () => {
    const msg = slackIncoming(base, ctx)!;
    assert.equal(msg.platform, "slack");
    assert.equal(msg.mentionsBot, true);
    assert.equal(msg.isDirect, false);
    assert.equal(msg.text, "hello");
    assert.equal(msg.threadId, base.ts);
    assert.deepEqual(msg.author, { id: "U0ALICE1", name: "Alice", isBot: false });
  });

  test("thread replies keep the thread; replies in the bot's thread count as replies to it", () => {
    const msg = slackIncoming({ ...base, text: "more", ts: "1700000001.000100", thread_ts: base.ts, parent_user_id: BOT }, ctx)!;
    assert.equal(msg.threadId, base.ts);
    assert.equal(msg.mentionsBot, false);
    assert.equal(msg.repliesToBot, true);
  });

  test("DMs are direct with no thread", () => {
    const msg = slackIncoming({ ...base, channel: "D0123", channel_type: "im", text: "hi" }, ctx)!;
    assert.equal(msg.isDirect, true);
    assert.equal(msg.threadId, undefined);
  });

  test("ignores its own messages, edits and empty messages; marks other bots", () => {
    assert.equal(slackIncoming({ ...base, user: BOT }, ctx), null);
    assert.equal(slackIncoming({ ...base, subtype: "message_changed" }, ctx), null);
    assert.equal(slackIncoming({ ...base, text: "  " }, ctx), null);
    assert.equal(slackIncoming({ ...base, user: undefined, bot_id: "B1" }, ctx)!.author.isBot, true);
  });

  test("readable connection errors", () => {
    assert.match(slackFailureHint({ data: { error: "invalid_auth" } }, "bot")!, /bot token/);
    assert.match(slackFailureHint({ data: { error: "invalid_auth" } }, "app")!, /app-level token/);
    assert.equal(slackFailureHint(new Error("x"), "bot"), undefined);
  });
});

describe("discord adapter helpers", () => {
  const names: MentionNames = {
    botUserId: "111111111111111111",
    botRoleIds: new Set(["222222222222222222"]),
    users: new Map([["333333333333333333", "Alice"]]),
    channels: new Map(),
    roles: new Map(),
  };

  test("mentions and rendering", () => {
    assert.equal(contentMentionsBot("<@111111111111111111> hi", names), true);
    assert.equal(contentMentionsBot("<@&222222222222222222> hi", names), true);
    assert.equal(contentMentionsBot("<@333333333333333333> hi", names), false);
    assert.equal(renderDiscordText("<@111111111111111111>, ask <@333333333333333333>", names), "ask @Alice");
  });

  test("readable login errors", () => {
    assert.match(loginFailureHint(new Error("Used disallowed intents"))!, /Message Content intent is disabled/);
    assert.match(loginFailureHint({ code: "TokenInvalid" })!, /Discord rejected the token/);
    assert.equal(loginFailureHint(new Error("network down")), undefined);
  });
});

describe("telegram adapter helpers", () => {
  test("mentions and HTML", () => {
    const r = stripBotMention("@helper_bot hi", [{ type: "mention", offset: 0, length: 11 }], { id: 1, username: "helper_bot" }, false);
    assert.deepEqual(r, { text: "hi", mentionsBot: true });
    assert.equal(markdownToTelegramHtml("**a** <b>"), "<b>a</b> &lt;b&gt;");
  });

  test("readable errors", () => {
    const err = new GrammyError("x", { ok: false, error_code: 401, description: "Unauthorized" }, "getMe", {});
    assert.match(telegramFailureHint(err)!, /Telegram rejected the token/);
  });
});

describe("adapter factory", () => {
  test("builds each adapter without connecting", async () => {
    const options = { botName: "Helper", log: new Logger("silent"), onStatus: () => {} };
    const d = await createAdapter("discord", { ...options, secrets: { token: "x" } });
    const t = await createAdapter("telegram", { ...options, secrets: { token: "123:abc" } });
    const sl = await createAdapter("slack", { ...options, secrets: { botToken: "xoxb-1", appToken: "xapp-1" } });
    assert.deepEqual([d.platform, t.platform, sl.platform], ["discord", "telegram", "slack"]);
    assert.equal(d.maxMessageLength, 2000);
    assert.ok(sl.formatting.includes("Slack"));
    await Promise.all([d.stop(), t.stop(), sl.stop()]);
  });

  test("ConnectorError is a plain Error with a readable message", () => {
    const e = new ConnectorError("Discord rejected the token");
    assert.ok(e instanceof Error);
    assert.equal(e.name, "ConnectorError");
  });
});
