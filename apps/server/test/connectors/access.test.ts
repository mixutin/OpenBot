import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decide, IdListError, isValidModel, normalizeIds } from "../../src/connectors/access.js";
import { ALICE, BOB, incoming } from "./fakes.js";

const CHANNEL = "800000000000000001";
const OTHER_CHANNEL = "800000000000000002";

describe("access gate", () => {
  test("empty or missing allowedUserIds means everyone may talk", () => {
    assert.deepEqual(decide({}, incoming()), { respond: true, text: "hello" });
    assert.deepEqual(decide({ allowedUserIds: [] }, incoming({ author: { id: BOB, name: "Bob" } })), { respond: true, text: "hello" });
  });

  test("an allowed user gets through, everyone else is ignored", () => {
    const config = { allowedUserIds: [ALICE] };
    assert.equal(decide(config, incoming()).respond, true);
    const denied = decide(config, incoming({ author: { id: BOB, name: "Bob" } }));
    assert.deepEqual(denied, { respond: false, reason: "user" });
  });

  test("several allowed users", () => {
    const config = { allowedUserIds: [ALICE, BOB] };
    assert.equal(decide(config, incoming({ author: { id: BOB, name: "Bob" } })).respond, true);
    assert.equal(decide(config, incoming({ author: { id: "323456789012345678", name: "Eve" } })).respond, false);
  });

  test("strangers in DMs get the private notice flag, never a run", () => {
    const d = decide({ allowedUserIds: [ALICE] }, incoming({ isDirect: true, mentionsBot: false, author: { id: BOB, name: "Bob" } }));
    assert.deepEqual(d, { respond: false, reason: "user", notice: "private" });
  });

  test("the user lock also applies when the stranger mentions the bot or replies to it", () => {
    const config = { allowedUserIds: [ALICE] };
    assert.equal(decide(config, incoming({ author: { id: BOB, name: "Bob" }, mentionsBot: true, repliesToBot: true })).respond, false);
    assert.equal(decide(config, incoming({ author: { id: BOB, name: "Bob" } }), { inBotThread: true }).respond, false);
  });

  test("channel filter: only listed channels (threads of a listed channel count)", () => {
    const config = { allowedChannelIds: [CHANNEL] };
    assert.equal(decide(config, incoming()).respond, true);
    assert.deepEqual(decide(config, incoming({ conversationId: OTHER_CHANNEL })), { respond: false, reason: "channel" });
    assert.equal(decide({ allowedChannelIds: ["700000000000000009"] }, incoming({ conversationId: OTHER_CHANNEL, threadId: "700000000000000009" })).respond, true);
  });

  test("channel filter does not block DMs; the user lock does", () => {
    assert.equal(decide({ allowedChannelIds: [CHANNEL] }, incoming({ isDirect: true, conversationId: "dm1" })).respond, true);
    assert.equal(
      decide({ allowedChannelIds: [CHANNEL], allowedUserIds: [ALICE] }, incoming({ isDirect: true, author: { id: BOB, name: "Bob" } })).respond,
      false,
    );
  });

  test("channel and user lists together", () => {
    const config = { allowedChannelIds: [CHANNEL], allowedUserIds: [ALICE] };
    assert.equal(decide(config, incoming()).respond, true);
    assert.equal(decide(config, incoming({ conversationId: OTHER_CHANNEL })).respond, false);
    assert.equal(decide(config, incoming({ author: { id: BOB, name: "Bob" } })).respond, false);
  });

  test("mention filter: group messages need a mention, a reply or a bot thread", () => {
    const quiet = incoming({ mentionsBot: false });
    assert.deepEqual(decide({}, quiet), { respond: false, reason: "not-addressed" });
    assert.equal(decide({ requireMention: true }, quiet).respond, false);
    assert.equal(decide({}, incoming({ mentionsBot: false, repliesToBot: true })).respond, true);
    assert.equal(decide({}, incoming({ mentionsBot: false, threadId: "t1", inBotThread: true })).respond, true);
    assert.equal(decide({}, incoming({ mentionsBot: false, threadId: "t1" }), { inBotThread: true }).respond, true);
  });

  test("requireMention false answers every message in allowed channels", () => {
    assert.equal(decide({ requireMention: false }, incoming({ mentionsBot: false })).respond, true);
    assert.equal(decide({ requireMention: false, allowedChannelIds: [CHANNEL] }, incoming({ mentionsBot: false, conversationId: OTHER_CHANNEL })).respond, false);
  });

  test("DMs are always answered for allowed people", () => {
    assert.equal(decide({}, incoming({ isDirect: true, mentionsBot: false })).respond, true);
  });

  test("other bots are ignored even when allowed", () => {
    assert.deepEqual(decide({ allowedUserIds: [ALICE] }, incoming({ author: { id: ALICE, name: "A", isBot: true } })), { respond: false, reason: "bot" });
  });

  test("the text is trimmed", () => {
    assert.deepEqual(decide({}, incoming({ text: "  hi  " })), { respond: true, text: "hi" });
  });
});

describe("platform ID validation", () => {
  test("Discord snowflakes: trimmed, de-duplicated, mentions accepted", () => {
    assert.deepEqual(normalizeIds("discord", "user", [` ${ALICE} `, ALICE, `<@!${BOB}>`]), [ALICE, BOB]);
    assert.deepEqual(normalizeIds("discord", "user", `${ALICE}, ${BOB}\n${ALICE}`), [ALICE, BOB]);
    assert.deepEqual(normalizeIds("discord", "channel", ["<#800000000000000001>"]), ["800000000000000001"]);
    assert.deepEqual(normalizeIds("discord", "user", ["", "  "]), []);
  });

  test("Discord rejects non-snowflakes with a hint", () => {
    assert.throws(() => normalizeIds("discord", "user", ["alice"]), (err: Error) => err instanceof IdListError && /Copy User ID/.test(err.message));
    assert.throws(() => normalizeIds("discord", "user", ["1234"]), IdListError);
    assert.throws(() => normalizeIds("discord", "user", ["123456789012345678901"]), IdListError);
  });

  test("Telegram user IDs are positive integers; chat IDs may be negative", () => {
    assert.deepEqual(normalizeIds("telegram", "user", ["123456789", " 42 "]), ["123456789", "42"]);
    assert.throws(() => normalizeIds("telegram", "user", ["-100123"]), IdListError);
    assert.throws(() => normalizeIds("telegram", "user", ["@alice"]), IdListError);
    assert.deepEqual(normalizeIds("telegram", "channel", ["-1001234567890"]), ["-1001234567890"]);
  });

  test("Slack user IDs start with U or W", () => {
    assert.deepEqual(normalizeIds("slack", "user", ["u012ab3cd", "W0ABCDEF", "<@U012AB3CD|alice>"]), ["U012AB3CD", "W0ABCDEF"]);
    assert.throws(() => normalizeIds("slack", "user", ["C012AB3CD"]), IdListError);
    assert.deepEqual(normalizeIds("slack", "channel", ["C012AB3CD"]), ["C012AB3CD"]);
    assert.throws(() => normalizeIds("slack", "channel", ["U012AB3CD"]), IdListError);
  });
});

describe("model choice", () => {
  test("known choices and any claude-* id are accepted", () => {
    assert.equal(isValidModel("claude-opus-5-5"), true);
    assert.equal(isValidModel("claude-sonnet-5-5"), true);
    assert.equal(isValidModel("claude-future-9-0"), true);
    assert.equal(isValidModel("claude-3.7-test"), true);
  });

  test("other ids are rejected", () => {
    assert.equal(isValidModel("gpt-4"), false);
    assert.equal(isValidModel("Claude-Opus"), false);
    assert.equal(isValidModel("claude-opus 5"), false);
    assert.equal(isValidModel(`claude-${"x".repeat(100)}`), false);
  });
});
