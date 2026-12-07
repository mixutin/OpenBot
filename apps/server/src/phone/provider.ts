/**
 * Telephony providers. The rest of the phone module only talks to the
 * PhoneProvider interface, so another provider (Telnyx TeXML + Conversation
 * Relay is the planned cheaper alternative) can be added by implementing it
 * and returning it from createProvider().
 *
 * Twilio is used through its REST API with plain fetch (no SDK):
 *   POST https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Calls.json
 * and webhooks are authenticated with the X-Twilio-Signature header.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { PhoneConfig } from "../settings/service.js";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface OutboundCallRequest {
  /** E.164 number to call. */
  to: string;
  /** E.164 caller id (the workspace's provider number). */
  from: string;
  /** URL the provider fetches the call instructions (TwiML) from once the call connects. */
  voiceUrl: string;
  /** URL the provider posts call status changes to. */
  statusUrl: string;
  /** Seconds to let it ring. */
  timeoutSeconds?: number;
}

export interface PlacedCall {
  /** The provider's id for the call (Twilio CallSid). */
  providerCallId: string;
  status: string;
}

export interface PhoneProvider {
  readonly name: "twilio" | "telnyx";
  placeCall(req: OutboundCallRequest): Promise<PlacedCall>;
  /** Hang up a call in progress. */
  hangup(providerCallId: string): Promise<void>;
  /**
   * Check that a webhook really comes from the provider.
   * url: the full public URL the provider requested (with query string);
   * params: the form-encoded POST body (empty for GET and WebSocket upgrades).
   */
  validateWebhook(url: string, params: Record<string, string>, headers: Record<string, string | string[] | undefined>): boolean;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

// ---------------------------------------------------------------- Twilio

/**
 * Twilio's request signature: base64(HMAC-SHA1(authToken, url + each POST
 * parameter's name and value, sorted by name)).
 */
export function twilioSignature(authToken: string, url: string, params: Record<string, string> = {}): string {
  let data = url;
  for (const key of Object.keys(params).sort()) data += key + params[key];
  return createHmac("sha1", authToken).update(data, "utf8").digest("base64");
}

/** Constant-time comparison of two strings (false when lengths differ). */
export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    // Still spend the same time so the length isn't leaked by an early return.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

export function validateTwilioSignature(
  authToken: string,
  signature: string | undefined,
  url: string,
  params: Record<string, string> = {},
): boolean {
  if (!authToken || !signature) return false;
  return safeEqual(twilioSignature(authToken, url, params), signature);
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
}

export const TWILIO_API = "https://api.twilio.com/2010-04-01";

export class TwilioProvider implements PhoneProvider {
  readonly name = "twilio" as const;

  constructor(
    private readonly accountSid: string,
    private readonly authToken: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly apiBase = TWILIO_API,
  ) {}

  private async request(path: string, form: Array<[string, string]>): Promise<Record<string, unknown>> {
    const url = `${this.apiBase}/Accounts/${encodeURIComponent(this.accountSid)}${path}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method: "POST",
        headers: {
          authorization: "Basic " + Buffer.from(`${this.accountSid}:${this.authToken}`).toString("base64"),
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new ProviderError(`Could not reach Twilio: ${(err as Error).message}`);
    }
    const text = await res.text();
    let body: Record<string, unknown> = {};
    try {
      body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      /* not JSON */
    }
    if (!res.ok) {
      const message = typeof body.message === "string" ? body.message : `HTTP ${res.status}`;
      const hint = res.status === 401 ? " Check the Account SID and Auth Token in the phone settings." : "";
      throw new ProviderError(`Twilio refused the request: ${message}.${hint}`, res.status);
    }
    return body;
  }

  async placeCall(req: OutboundCallRequest): Promise<PlacedCall> {
    const body = await this.request("/Calls.json", [
      ["To", req.to],
      ["From", req.from],
      ["Url", req.voiceUrl],
      ["Method", "POST"],
      ["StatusCallback", req.statusUrl],
      ["StatusCallbackMethod", "POST"],
      ...(["initiated", "ringing", "answered", "completed"].map((e) => ["StatusCallbackEvent", e]) as Array<[string, string]>),
      ["Timeout", String(req.timeoutSeconds ?? 30)],
    ]);
    const sid = typeof body.sid === "string" ? body.sid : "";
    if (!sid) throw new ProviderError("Twilio accepted the call but didn't return its id.");
    return { providerCallId: sid, status: typeof body.status === "string" ? body.status : "queued" };
  }

  async hangup(providerCallId: string): Promise<void> {
    await this.request(`/Calls/${encodeURIComponent(providerCallId)}.json`, [["Status", "completed"]]);
  }

  validateWebhook(url: string, params: Record<string, string>, headers: Record<string, string | string[] | undefined>): boolean {
    return validateTwilioSignature(this.authToken, headerValue(headers, "x-twilio-signature"), url, params);
  }
}

// ---------------------------------------------------------------- factory

export type ProviderResult = { provider: PhoneProvider } | { provider: null; reason: string };

/**
 * The provider for the current phone settings, or why there is none.
 * Telnyx: add a TelnyxProvider (TeXML calls API + its signature check) here;
 * the TwiML/TeXML and the relay protocol are designed to be shared.
 */
export function createProvider(config: PhoneConfig, fetchImpl: FetchLike = fetch): ProviderResult {
  switch (config.provider) {
    case "twilio":
      if (!config.accountSid || !config.authToken) {
        return { provider: null, reason: "Enter the Twilio Account SID and Auth Token in Settings, Phone." };
      }
      if (!config.number) return { provider: null, reason: "Enter the Twilio phone number (E.164, like +358401234567) in Settings, Phone." };
      return { provider: new TwilioProvider(config.accountSid, config.authToken, fetchImpl) };
    case "telnyx":
      return { provider: null, reason: "Telnyx isn't supported yet. Choose Twilio in Settings, Phone." };
    default:
      return { provider: null, reason: "Phone calls are off. Choose a provider in Settings, Phone." };
  }
}
