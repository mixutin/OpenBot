import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createProvider, ProviderError, safeEqual, TwilioProvider, twilioSignature, validateTwilioSignature } from "../../src/phone/provider.js";

describe("Twilio request signature", () => {
  // The example from Twilio's webhook security docs: HMAC-SHA1 of the URL followed by the
  // sorted POST parameters (name + value), base64, with the auth token as key.
  const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
  const params = { CallSid: "CA1234567890ABCDE", Caller: "+12349013030", Digits: "1234", From: "+12349013030", To: "+18005551212" };
  const expected = "0/KCTR6DLpKmkAf8muzZqo1nDgQ=";

  test("matches the documented vector", () => {
    assert.equal(twilioSignature("12345", url, params), expected);
    assert.equal(validateTwilioSignature("12345", expected, url, params), true);
  });

  test("parameter order in the request doesn't matter", () => {
    const shuffled = { To: params.To, Digits: params.Digits, CallSid: params.CallSid, From: params.From, Caller: params.Caller };
    assert.equal(twilioSignature("12345", url, shuffled), expected);
  });

  test("rejects a wrong token, URL, parameter or missing signature", () => {
    assert.equal(validateTwilioSignature("54321", expected, url, params), false);
    assert.equal(validateTwilioSignature("12345", expected, url + "&x=1", params), false);
    assert.equal(validateTwilioSignature("12345", expected, url, { ...params, Digits: "9" }), false);
    assert.equal(validateTwilioSignature("12345", undefined, url, params), false);
    assert.equal(validateTwilioSignature("", expected, url, params), false);
  });

  test("safeEqual handles different lengths", () => {
    assert.equal(safeEqual("abc", "abc"), true);
    assert.equal(safeEqual("abc", "abcd"), false);
    assert.equal(safeEqual("", ""), true);
  });

  test("validateWebhook reads the lowercase header", () => {
    const p = new TwilioProvider("AC1", "12345");
    assert.equal(p.validateWebhook(url, params, { "x-twilio-signature": expected }), true);
    assert.equal(p.validateWebhook(url, params, {}), false);
  });
});

describe("TwilioProvider REST", () => {
  test("placeCall posts the form with basic auth", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const p = new TwilioProvider("ACabc", "tok", async (u, init) => {
      calls.push({ url: u, init: init! });
      return new Response(JSON.stringify({ sid: "CA9", status: "queued" }), { status: 201 });
    });
    const placed = await p.placeCall({ to: "+358401234567", from: "+358400000000", voiceUrl: "https://x/voice?call=1", statusUrl: "https://x/status" });
    assert.deepEqual(placed, { providerCallId: "CA9", status: "queued" });
    assert.equal(calls[0]!.url, "https://api.twilio.com/2010-04-01/Accounts/ACabc/Calls.json");
    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.equal(headers.authorization, "Basic " + Buffer.from("ACabc:tok").toString("base64"));
    const form = new URLSearchParams(String(calls[0]!.init.body));
    assert.equal(form.get("To"), "+358401234567");
    assert.equal(form.get("From"), "+358400000000");
    assert.equal(form.get("Url"), "https://x/voice?call=1");
    assert.equal(form.get("StatusCallback"), "https://x/status");
    assert.deepEqual(form.getAll("StatusCallbackEvent"), ["initiated", "ringing", "answered", "completed"]);
  });

  test("errors become ProviderError with Twilio's message", async () => {
    const p = new TwilioProvider("ACabc", "tok", async () => new Response(JSON.stringify({ message: "Authenticate" }), { status: 401 }));
    await assert.rejects(p.placeCall({ to: "+1", from: "+2", voiceUrl: "u", statusUrl: "s" }), (err: unknown) => {
      assert.ok(err instanceof ProviderError);
      assert.match(err.message, /Authenticate/);
      assert.match(err.message, /Auth Token/);
      return true;
    });
    const down = new TwilioProvider("ACabc", "tok", async () => {
      throw new Error("ECONNREFUSED");
    });
    await assert.rejects(down.hangup("CA1"), /Could not reach Twilio/);
  });

  test("createProvider explains what is missing; Telnyx isn't implemented yet", () => {
    const none = createProvider({ provider: "none", number: "" });
    assert.equal(none.provider, null);
    const noCreds = createProvider({ provider: "twilio", number: "+358401" });
    assert.ok(!noCreds.provider && /Account SID/.test(noCreds.reason));
    const telnyx = createProvider({ provider: "telnyx", number: "+358401", apiKey: "k" });
    assert.ok(!telnyx.provider && /Telnyx/.test(telnyx.reason));
    const ok = createProvider({ provider: "twilio", number: "+358401", accountSid: "AC", authToken: "t" });
    assert.ok(ok.provider instanceof TwilioProvider);
  });
});
