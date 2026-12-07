import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_OPTIONS } from "../../src/phone/options.js";
import { EndMarkerFilter, END_MARKER, firstTurnPrompt, relayMessageSchema, stripEndMarker } from "../../src/phone/relay.js";
import { outboundGreeting, rejectInboundTwiml, relayTwiml, xmlEscape } from "../../src/phone/twiml.js";
import { attribute } from "./helpers.js";

describe("TwiML", () => {
  test("ConversationRelay with escaped attributes and settings", () => {
    const xml = relayTwiml({
      relayUrl: "wss://openbot.example.com/api/phone/relay?call=ABC&token=t0k",
      actionUrl: "https://openbot.example.com/api/phone/twilio/action?call=ABC&sig=s",
      welcomeGreeting: 'Hei "Ana" <3 & kaikki',
      options: { ...DEFAULT_OPTIONS, speechModel: "" },
    });
    assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?><Response><Connect action="'));
    assert.match(xml, /<ConversationRelay [^>]*><\/ConversationRelay><\/Connect><\/Response>$/);
    assert.equal(attribute(xml, "ConversationRelay", "url"), "wss://openbot.example.com/api/phone/relay?call=ABC&token=t0k");
    assert.match(xml, /url="wss:\/\/openbot\.example\.com\/api\/phone\/relay\?call=ABC&amp;token=t0k"/);
    assert.equal(attribute(xml, "ConversationRelay", "welcomeGreeting"), 'Hei "Ana" <3 & kaikki');
    assert.equal(attribute(xml, "ConversationRelay", "language"), "fi-FI");
    assert.equal(attribute(xml, "ConversationRelay", "ttsProvider"), "Google");
    assert.equal(attribute(xml, "ConversationRelay", "voice"), "fi-FI-Wavenet-A");
    assert.equal(attribute(xml, "ConversationRelay", "transcriptionProvider"), "Google");
    assert.equal(attribute(xml, "ConversationRelay", "interruptible"), "any");
    assert.equal(attribute(xml, "ConversationRelay", "dtmfDetection"), "true");
    // Empty settings are left out.
    assert.equal(attribute(xml, "ConversationRelay", "speechModel"), undefined);
  });

  test("xmlEscape removes characters XML can't hold", () => {
    assert.equal(xmlEscape("a\u0000b\u0007c"), "abc");
    assert.equal(xmlEscape(`<&>"'`), "&lt;&amp;&gt;&quot;&apos;");
  });

  test("greetings say it's an AI assistant and why it calls", () => {
    const fi = outboundGreeting({ language: "fi-FI", personName: "Ana Virtanen", agentName: "Olli", workspaceName: "Acme", reason: "raportti on valmis" });
    assert.equal(fi, "Hei Ana, tässä Olli, Acme-työtilan tekoälyavustaja. Soitan tästä asiasta: raportti on valmis");
    const en = outboundGreeting({ language: "en-US", personName: "Bo", agentName: "Olli", workspaceName: "Acme", reason: "x".repeat(400) });
    assert.match(en, /^Hi Bo, this is Olli, the AI assistant from Acme\./);
    assert.ok(en.length < 320);
  });

  test("inbound rejection speaks Finnish and English, then hangs up", () => {
    const xml = rejectInboundTwiml();
    assert.match(xml, /<Say language="fi-FI">[^<]+<\/Say><Say language="en-US">[^<]+<\/Say><Hangup\/><\/Response>$/);
  });
});

describe("relay helpers", () => {
  test("EndMarkerFilter never lets the marker through, even split across deltas", () => {
    const f = new EndMarkerFilter();
    const out = ["Kiitos, ", "näkemiin! [E", "ND C", "ALL]", " extra"].map((d) => f.push(d)).join("") + f.end();
    assert.equal(out, "Kiitos, näkemiin! ");
    assert.equal(f.sawMarker, true);
  });

  test("EndMarkerFilter releases held-back text that wasn't the marker", () => {
    const f = new EndMarkerFilter();
    let out = f.push("Hinta on [E");
    assert.equal(out, "Hinta on ");
    out += f.push("UR] 5.");
    out += f.end();
    assert.equal(out, "Hinta on [EUR] 5.");
    assert.equal(f.sawMarker, false);
  });

  test("stripEndMarker", () => {
    assert.deepEqual(stripEndMarker(`Hei hei! ${END_MARKER}`), { text: "Hei hei!", end: true });
    assert.deepEqual(stripEndMarker("Jatketaan."), { text: "Jatketaan.", end: false });
  });

  test("first turn carries the situation", () => {
    const p = firstTurnPrompt({ direction: "outbound", personName: "Ana", language: "fi-FI", greeting: "Hei Ana", reason: "raportti", context: "#sales", said: "Moi" });
    assert.match(p, /You called Ana\./);
    assert.match(p, /Why you called: raportti/);
    assert.match(p, /#sales/);
    assert.match(p, /Speak Finnish/);
    assert.match(p, /\[END CALL\]/);
    assert.match(p, /They said: Moi$/);
  });

  test("relay message schema", () => {
    assert.equal(relayMessageSchema.safeParse({ type: "prompt", voicePrompt: "hei", last: true, lang: "fi-FI" }).success, true);
    assert.equal(relayMessageSchema.safeParse({ type: "setup", callSid: "CA1", customParameters: {} }).success, true);
    assert.equal(relayMessageSchema.safeParse({ type: "prompt" }).success, false);
    assert.equal(relayMessageSchema.safeParse({ type: "bogus" }).success, false);
  });
});
