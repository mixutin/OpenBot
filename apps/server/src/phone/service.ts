/**
 * PhoneService: places calls through the provider, answers the provider's
 * webhooks, and runs the voice conversation over the ConversationRelay
 * WebSocket with the agent (ctx.runner.runExternal).
 *
 * Live call state (one-time relay token, transcript in progress, the run
 * being spoken) is kept in memory; phone_calls stores the record.
 */
import { createHmac, randomBytes } from "node:crypto";
import type { Agent, PhoneCall } from "@openbot/shared";
import type { WebSocket } from "ws";
import type { PlaceCallRequest, PhoneService } from "../agents/contracts.js";
import type { ServerContext } from "../context.js";
import { conflict, forbidden, HttpError, notFound, tooManyRequests, badRequest } from "../lib/errors.js";
import { registerSecret, type Logger } from "../lib/logger.js";
import { readOptions, type PhoneOptions } from "./options.js";
import { createProvider, safeEqual, ProviderError, type FetchLike, type PhoneProvider } from "./provider.js";
import {
  EndMarkerFilter,
  firstTurnPrompt,
  relayMessageSchema,
  speechDurationMs,
  SPOKEN_FORMATTING,
  stripEndMarker,
  type OutgoingRelayMessage,
  type RelayMessage,
} from "./relay.js";
import { callToDto, FINAL_STATUSES, mapProviderStatus, PhoneCallStore, type CallStatus, type PhoneCallRow, type TranscriptEntry } from "./store.js";
import {
  hangupTwiml,
  inboundGreeting,
  outboundGreeting,
  rejectInboundTwiml,
  relayTwiml,
  spokenApology,
  spokenTimeUp,
  unavailableTwiml,
} from "./twiml.js";

export const PATHS = {
  voice: "/api/phone/twilio/voice",
  status: "/api/phone/twilio/status",
  action: "/api/phone/twilio/action",
  relay: "/api/phone/relay",
} as const;

/** How long the one-time relay token in the TwiML stays valid before Twilio connects. */
const TOKEN_TTL_MS = 2 * 60_000;
/** Forget calls that never reported back (no status callback, no socket). */
const STALE_CALL_MS = 3 * 60 * 60_000;
/** Most outbound calls the whole workspace places per hour (toll-fraud guard on top of the per-agent and per-person limits). */
const MAX_WORKSPACE_CALLS_PER_HOUR = 60;

export interface PhoneServiceOptions {
  fetch?: FetchLike;
  /** How long to wait after the agent's goodbye before ending the call (default: estimated speech time). */
  endDelayMs?: (spokenText: string) => number;
  /** How long a dropped relay socket may stay away before the call is treated as over. Default 5 s. */
  reconnectGraceMs?: number;
}

interface LiveCall {
  callId: string;
  agentId: string;
  userId: string | null;
  personName: string;
  number: string;
  direction: PhoneCall["direction"];
  reason: string;
  context?: string;
  channelId?: string;
  greeting: string;
  language: string;
  transcript: TranscriptEntry[];
  token?: { value: string; expiresAt: number; used: boolean };
  socket?: WebSocket;
  run?: { controller: AbortController; entry: TranscriptEntry };
  /**
   * We know who is on the line: outbound calls (we dialled the member's number) and inbound
   * calls whose caller ID the carrier verified (STIR/SHAKEN "A"). Unverified inbound callers
   * talk to the agent without tools.
   */
  verified: boolean;
  /** Agent replies completed so far; until the first one, each turn carries the call's context. */
  turns: number;
  /** A relay socket has connected at least once. */
  connected: boolean;
  ending: boolean;
  finished: boolean;
  createdAt: number;
  timers: Set<NodeJS.Timeout>;
}

export interface WebhookResult {
  status: number;
  twiml: string;
}

export interface PhoneStatus {
  configured: boolean;
  /** Why calls can't be placed, when configured is false. */
  reason: string | null;
  provider: "none" | "twilio" | "telnyx";
  number: string;
  /** Public HTTPS base URL the provider calls back, if there is one. */
  publicUrl: string | null;
  /** URLs to enter in the provider's console (the number's voice webhook for inbound calls). */
  webhooks: { voice: string; status: string } | null;
}

type Headers = Record<string, string | string[] | undefined>;

export class PhoneServiceImpl implements PhoneService {
  readonly calls: PhoneCallStore;
  private readonly live = new Map<string, LiveCall>();
  private readonly log: Logger;
  private readonly fetchImpl: FetchLike;
  private readonly signKey: Buffer;
  private readonly sweeper: NodeJS.Timeout;
  private closed = false;

  constructor(
    private readonly ctx: ServerContext,
    private readonly opts: PhoneServiceOptions = {},
  ) {
    this.calls = new PhoneCallStore(ctx.db);
    this.log = ctx.log.child("phone");
    this.fetchImpl = opts.fetch ?? ((input, init) => fetch(input, init));
    this.signKey = ctx.secrets.deriveKey("openbot:phone:webhook-url");
    this.sweeper = setInterval(() => this.sweep(), 60_000);
    this.sweeper.unref();
  }

  // ------------------------------------------------------------ configuration

  options(): PhoneOptions {
    return readOptions(this.ctx.settings);
  }

  /** The public HTTPS base URL, or why there is none. */
  publicBase(): { url: string; reason?: undefined } | { url: null; reason: string } {
    const base = (this.ctx.config.publicUrl ?? this.ctx.baseUrl()).replace(/\/+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(base);
    } catch {
      return { url: null, reason: "Set OPENBOT_PUBLIC_URL to the server's public https:// address." };
    }
    const local = ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].includes(parsed.hostname);
    if (parsed.protocol !== "https:" || local) {
      return {
        url: null,
        reason:
          "Phone calls need a public https:// address the provider can reach. Set OPENBOT_PUBLIC_URL (publicUrl in the config file) to it, e.g. https://chat.example.com behind Caddy, or a tunnel URL in individual mode.",
      };
    }
    return { url: base };
  }

  private provider(): { provider: PhoneProvider } | { provider: null; reason: string } {
    const config = this.ctx.settings.phoneConfig();
    registerSecret(config.authToken);
    registerSecret(config.apiKey);
    return createProvider(config, this.fetchImpl);
  }

  status(): PhoneStatus {
    const config = this.ctx.settings.phoneConfig();
    const provider = this.provider();
    const base = this.publicBase();
    const reason = !provider.provider ? provider.reason : base.url === null ? base.reason : null;
    return {
      configured: reason === null,
      reason,
      provider: config.provider,
      number: config.number,
      publicUrl: base.url,
      webhooks: base.url ? { voice: base.url + PATHS.voice, status: base.url + PATHS.status } : null,
    };
  }

  configured(): boolean {
    return this.status().configured;
  }

  private ready(): { provider: PhoneProvider; base: string } {
    const provider = this.provider();
    if (!provider.provider) throw new HttpError(409, "phone_not_configured", provider.reason);
    const base = this.publicBase();
    if (base.url === null) throw new HttpError(409, "phone_not_configured", base.reason);
    return { provider: provider.provider, base: base.url };
  }

  // ------------------------------------------------------------ calls

  listCalls(limit?: number): PhoneCall[] {
    return this.calls.list({ limit }).map(callToDto);
  }

  listCallsForUser(userId: string, limit?: number): PhoneCall[] {
    return this.calls.list({ userId, limit }).map(callToDto);
  }

  /** For agents: the agent needs the phone capability. */
  async placeCall(req: PlaceCallRequest): Promise<PhoneCall> {
    const agent = this.ctx.agents.get(req.agentId);
    if (!agent) throw notFound("That agent doesn't exist.", "agent_not_found");
    if (!agent.capabilities.phone) {
      throw forbidden(`${agent.name} isn't allowed to make phone calls. Turn on the phone capability in the agent's settings.`, "phone_not_allowed");
    }
    return this.startCall(agent, req);
  }

  /** For manual test calls (permission checked by the route), no capability needed. */
  async placeTestCall(req: PlaceCallRequest): Promise<PhoneCall> {
    const agent = this.ctx.agents.get(req.agentId);
    if (!agent) throw notFound("That agent doesn't exist.", "agent_not_found");
    return this.startCall(agent, req);
  }

  private async startCall(agent: Agent, req: PlaceCallRequest): Promise<PhoneCall> {
    const { provider, base } = this.ready();
    const user = this.ctx.users.get(req.userId);
    if (!user || user.disabled_at) throw notFound("That person isn't in this workspace.", "user_not_found");
    if (!user.phone) throw badRequest(`${user.name} hasn't added a phone number to their profile.`, "no_phone_number");
    const reason = req.reason.trim();
    if (!reason) throw badRequest("Say why the agent is calling.");
    if (this.calls.activeForUser(user.id).length > 0) throw conflict(`${user.name} is already on a call.`, "call_in_progress");
    const options = this.options();
    const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    if (this.calls.countRecentOutbound(agent.id, hourAgo) >= options.maxCallsPerAgentPerHour) {
      throw tooManyRequests(`${agent.name} has placed too many calls in the last hour. Try again later.`, "too_many_calls");
    }
    // Also per person and for the whole workspace, so many agents can't add up to many calls to one number.
    if (this.calls.countRecentOutboundToUser(user.id, hourAgo) >= options.maxCallsPerAgentPerHour) {
      throw tooManyRequests(`${user.name} has been called too many times in the last hour. Try again later.`, "too_many_calls");
    }
    if (this.calls.countRecent("outbound", hourAgo) >= MAX_WORKSPACE_CALLS_PER_HOUR) {
      throw tooManyRequests("This workspace has placed too many calls in the last hour. Try again later.", "too_many_calls");
    }

    const row = this.calls.create({ agentId: agent.id, userId: user.id, direction: "outbound", number: user.phone, reason });
    const live = this.track({
      callId: row.id,
      agentId: agent.id,
      userId: user.id,
      personName: user.name,
      number: user.phone,
      direction: "outbound",
      verified: true,
      reason,
      context: req.context?.trim() || undefined,
      channelId: req.channelId,
      language: options.language,
      greeting: outboundGreeting({
        language: options.language,
        personName: user.name,
        agentName: agent.name,
        workspaceName: this.ctx.settings.workspaceName(),
        reason,
      }),
    });
    this.emit(row);

    try {
      const placed = await provider.placeCall({
        to: user.phone,
        from: this.ctx.settings.phoneConfig().number,
        voiceUrl: `${base}${PATHS.voice}?call=${row.id}&sig=${this.sign(row.id)}`,
        statusUrl: `${base}${PATHS.status}?call=${row.id}&sig=${this.sign(row.id)}`,
      });
      this.calls.setProviderCallId(row.id, placed.providerCallId);
      this.log.info(`Placed call ${row.id} from agent ${agent.id}.`);
      return callToDto(this.calls.get(row.id)!);
    } catch (err) {
      this.finish(live, "failed");
      if (err instanceof ProviderError) throw new HttpError(502, "provider_error", err.message);
      throw err;
    }
  }

  private track(input: Omit<LiveCall, "transcript" | "turns" | "connected" | "ending" | "finished" | "createdAt" | "timers">): LiveCall {
    const live: LiveCall = { ...input, transcript: [], turns: 0, connected: false, ending: false, finished: false, createdAt: Date.now(), timers: new Set() };
    this.live.set(live.callId, live);
    return live;
  }

  /** HMAC that ties a webhook URL to a call, so only URLs we generated are accepted. */
  sign(callId: string): string {
    return createHmac("sha256", this.signKey).update(`call:${callId}`).digest("base64url").slice(0, 32);
  }

  private verifySigned(callId: string | undefined, sig: string | undefined): boolean {
    return Boolean(callId && sig && safeEqual(this.sign(callId), sig));
  }

  // ------------------------------------------------------------ webhooks

  /**
   * Check a provider webhook. url = the public URL (base + path + query).
   * Returns the provider when the signature is valid.
   */
  private authenticate(url: string, params: Record<string, string>, headers: Headers): PhoneProvider | null {
    const provider = this.provider().provider;
    if (!provider) return null;
    return provider.validateWebhook(url, params, headers) ? provider : null;
  }

  /** The public URL a webhook request was made to. */
  webhookUrl(requestUrl: string): string | null {
    const base = this.publicBase();
    return base.url ? base.url + requestUrl : null;
  }

  /** POST /api/phone/twilio/voice: the call connected (outbound) or rang in (inbound). */
  handleVoice(requestUrl: string, query: Record<string, string | undefined>, params: Record<string, string>, headers: Headers): WebhookResult {
    const url = this.webhookUrl(requestUrl);
    const options = this.options();
    if (!url || !this.authenticate(url, params, headers)) return { status: 403, twiml: hangupTwiml() };

    if (query.call !== undefined) {
      if (!this.verifySigned(query.call, query.sig)) return { status: 403, twiml: hangupTwiml() };
      const live = this.live.get(query.call) ?? this.restore(query.call);
      if (!live || live.finished) return { status: 200, twiml: unavailableTwiml(options.language) };
      if (params.CallSid && !this.calls.get(live.callId)?.provider_call_id) this.calls.setProviderCallId(live.callId, params.CallSid);
      this.updateStatus(live.callId, "in-progress");
      return { status: 200, twiml: this.connectTwiml(live, options) };
    }
    return this.handleInbound(params, options);
  }

  private handleInbound(params: Record<string, string>, options: PhoneOptions): WebhookResult {
    const from = (params.From ?? "").trim();
    // Caller ID is only a hint: a number on two profiles identifies nobody.
    const matches = from
      ? this.ctx.db.all<{ id: string; name: string }>("SELECT id, name FROM users WHERE phone = ? AND disabled_at IS NULL LIMIT 2", from)
      : [];
    const user = matches.length === 1 ? matches[0] : undefined;
    const agent = options.inboundAgentId ? this.ctx.agents.get(options.inboundAgentId) : undefined;
    if (!user || !agent || !this.ctx.agents.isVisibleTo(agent, user.id)) {
      this.log.info(user ? "Inbound call turned away: no agent answers the number (set phone.inboundAgentId)." : "Inbound call from an unknown number turned away.");
      return { status: 200, twiml: rejectInboundTwiml() };
    }
    const existing = params.CallSid ? this.calls.getByProviderId(params.CallSid) : undefined;
    const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    if (!existing && this.calls.countRecent("inbound", hourAgo, from) >= options.maxCallsPerAgentPerHour) {
      this.log.warn("Inbound call turned away: too many calls from this number in the last hour.");
      return { status: 200, twiml: rejectInboundTwiml() };
    }
    // Caller ID can be faked; only the carrier's full attestation (Twilio's StirVerstat) proves the number.
    const verified = params.StirVerstat === "TN-Validation-Passed-A";
    const live =
      (existing && this.live.get(existing.id)) ??
      (() => {
        const row = this.calls.create({ agentId: agent.id, userId: user.id, direction: "inbound", number: from, reason: "", providerCallId: params.CallSid });
        this.calls.setStatus(row.id, "in-progress");
        this.emit(this.calls.get(row.id)!);
        return this.track({
          callId: row.id,
          agentId: agent.id,
          userId: user.id,
          personName: user.name,
          number: from,
          direction: "inbound",
          verified,
          reason: "",
          language: options.language,
          greeting: inboundGreeting({ language: options.language, personName: user.name, agentName: agent.name, workspaceName: this.ctx.settings.workspaceName() }),
        });
      })();
    if (live.finished) return { status: 200, twiml: unavailableTwiml(options.language) };
    return { status: 200, twiml: this.connectTwiml(live, options) };
  }

  /** After a restart the in-memory state is gone; rebuild what the record has (no context or channel). */
  private restore(callId: string): LiveCall | undefined {
    const row = this.calls.get(callId);
    if (!row || FINAL_STATUSES.has(row.status)) return undefined;
    const agent = this.ctx.agents.get(row.agent_id);
    const user = row.user_id ? this.ctx.users.get(row.user_id) : undefined;
    if (!agent) return undefined;
    const language = this.options().language;
    const personName = user?.name ?? row.number;
    const live = this.track({
      callId: row.id,
      agentId: agent.id,
      userId: row.user_id,
      personName,
      number: row.number,
      direction: row.direction,
      // The attestation isn't stored: a restored inbound call counts as unverified.
      verified: row.direction === "outbound",
      reason: row.reason,
      language,
      greeting:
        row.direction === "outbound"
          ? outboundGreeting({ language, personName, agentName: agent.name, workspaceName: this.ctx.settings.workspaceName(), reason: row.reason })
          : inboundGreeting({ language, personName, agentName: agent.name, workspaceName: this.ctx.settings.workspaceName() }),
    });
    live.transcript = callToDto(row).transcript;
    return live;
  }

  private connectTwiml(live: LiveCall, options: PhoneOptions): string {
    const base = this.publicBase().url!;
    const token = randomBytes(24).toString("base64url");
    live.token = { value: token, expiresAt: Date.now() + TOKEN_TTL_MS, used: false };
    const wss = base.replace(/^https:/, "wss:");
    return relayTwiml({
      relayUrl: `${wss}${PATHS.relay}?call=${live.callId}&token=${token}`,
      actionUrl: `${base}${PATHS.action}?call=${live.callId}&sig=${this.sign(live.callId)}`,
      welcomeGreeting: live.greeting,
      options,
    });
  }

  /** POST /api/phone/twilio/status: call progress from the provider. */
  handleStatus(requestUrl: string, query: Record<string, string | undefined>, params: Record<string, string>, headers: Headers): WebhookResult {
    const url = this.webhookUrl(requestUrl);
    if (!url || !this.authenticate(url, params, headers)) return { status: 403, twiml: "" };
    let row: PhoneCallRow | undefined;
    if (query.call !== undefined) {
      if (!this.verifySigned(query.call, query.sig)) return { status: 403, twiml: "" };
      row = this.calls.get(query.call);
    } else if (params.CallSid) {
      row = this.calls.getByProviderId(params.CallSid);
    }
    if (!row) return { status: 200, twiml: "" };
    if (params.CallSid && !row.provider_call_id) this.calls.setProviderCallId(row.id, params.CallSid);
    const status = mapProviderStatus(params.CallStatus);
    if (status) {
      if (FINAL_STATUSES.has(status)) {
        const live = this.live.get(row.id) ?? this.restore(row.id);
        if (live) this.finish(live, status);
        else this.updateStatus(row.id, status);
      } else {
        this.updateStatus(row.id, status);
      }
    }
    return { status: 200, twiml: "" };
  }

  /** POST /api/phone/twilio/action: the relay session ended (we sent "end", or it failed). Hang up. */
  handleAction(requestUrl: string, query: Record<string, string | undefined>, params: Record<string, string>, headers: Headers): WebhookResult {
    const url = this.webhookUrl(requestUrl);
    if (!url || !this.authenticate(url, params, headers) || !this.verifySigned(query.call, query.sig)) {
      return { status: 403, twiml: hangupTwiml() };
    }
    const live = this.live.get(query.call!);
    if (live && !live.finished) this.finish(live, "completed");
    return { status: 200, twiml: hangupTwiml() };
  }

  // ------------------------------------------------------------ relay WebSocket

  /**
   * Check a relay connection before the upgrade: the one-time token from the
   * TwiML, and the provider's signature when it sends one. A token works once;
   * the same call may reconnect with it while the call is live and has no socket.
   */
  acceptRelay(requestUrl: string, query: Record<string, string | undefined>, headers: Headers): { ok: true; callId: string } | { ok: false; status: number; message: string } {
    const live = query.call ? this.live.get(query.call) : undefined;
    const token = live?.token;
    if (!live || !token || !query.token || !safeEqual(token.value, query.token) || live.finished) {
      return { ok: false, status: 403, message: "Unknown or expired call." };
    }
    if (!token.used && Date.now() > token.expiresAt) return { ok: false, status: 403, message: "Unknown or expired call." };
    if (token.used && live.socket) return { ok: false, status: 409, message: "The call is already connected." };
    if (headers["x-twilio-signature"] !== undefined) {
      const base = this.publicBase().url;
      const provider = this.provider().provider;
      const wssUrl = base ? base.replace(/^https:/, "wss:") + requestUrl : "";
      const ok = provider && base && (provider.validateWebhook(wssUrl, {}, headers) || provider.validateWebhook(base + requestUrl, {}, headers));
      if (!ok) return { ok: false, status: 403, message: "Invalid signature." };
    }
    token.used = true;
    return { ok: true, callId: live.callId };
  }

  attachRelay(callId: string, socket: WebSocket): void {
    const live = this.live.get(callId);
    if (!live || live.finished) {
      socket.close(1008, "Unknown call");
      return;
    }
    live.socket = socket;
    if (!live.connected) {
      live.connected = true;
      const maxMs = this.options().maxCallMinutes * 60_000;
      this.later(live, maxMs, () => this.timeUp(live));
    }
    let unknown = 0;
    socket.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        parsed = null;
      }
      const msg = relayMessageSchema.safeParse(parsed);
      if (!msg.success) {
        if (++unknown > 20) socket.close(1008, "Too many unknown messages");
        return;
      }
      this.onRelayMessage(live, msg.data).catch((err) => this.log.error(`Relay message for call ${live.callId} failed:`, err));
    });
    socket.on("close", () => {
      if (live.socket !== socket) return;
      live.socket = undefined;
      if (live.finished) return;
      this.later(live, this.opts.reconnectGraceMs ?? 5000, () => {
        if (!live.socket && !live.finished) this.finish(live);
      });
    });
    socket.on("error", (err) => this.log.warn(`Relay socket error on call ${live.callId}: ${err.message}`));
  }

  private async onRelayMessage(live: LiveCall, msg: RelayMessage): Promise<void> {
    if (live.finished) return;
    switch (msg.type) {
      case "setup":
        if (msg.callSid && !this.calls.get(live.callId)?.provider_call_id) this.calls.setProviderCallId(live.callId, msg.callSid);
        this.updateStatus(live.callId, "in-progress");
        return;
      case "prompt": {
        if (msg.last === false) return; // partial transcript; wait for the final one
        const text = msg.voicePrompt.trim();
        if (!text || live.ending) return;
        this.addTranscript(live, "person", text);
        await this.respond(live, text);
        return;
      }
      case "interrupt":
        this.interrupt(live, msg.utteranceUntilInterrupt);
        return;
      case "dtmf": {
        if (live.ending) return;
        this.addTranscript(live, "person", `(pressed ${msg.digit})`);
        await this.respond(live, `[The person pressed the key ${msg.digit} on the phone keypad.]`);
        return;
      }
      case "error":
        this.log.warn(`ConversationRelay reported an error on call ${live.callId}: ${msg.description ?? "(no description)"}`);
        return;
    }
  }

  private send(live: LiveCall, message: OutgoingRelayMessage): void {
    const socket = live.socket;
    if (socket && socket.readyState === 1) socket.send(JSON.stringify(message));
  }

  /** Ask the agent and stream its reply to text-to-speech. */
  private async respond(live: LiveCall, said: string): Promise<void> {
    // A new turn while the agent is still talking: keep what was said so far, stop the old run.
    if (live.run) this.interrupt(live, undefined);
    const runner = (this.ctx as Partial<ServerContext>).runner;
    const options = this.options();
    const controller = new AbortController();
    const entry: TranscriptEntry = { speaker: "agent", text: "", at: new Date().toISOString() };
    live.run = { controller, entry };
    const prompt =
      live.turns === 0
        ? firstTurnPrompt({
            direction: live.direction,
            personName: live.personName,
            verified: live.verified,
            language: live.language,
            greeting: live.greeting,
            reason: live.reason,
            context: live.context,
            said,
          })
        : said;
    const filter = new EndMarkerFilter();
    let spoken = "";
    const speak = (text: string) => {
      if (!text || controller.signal.aborted) return;
      spoken += text;
      entry.text = spoken.trim();
      this.send(live, { type: "text", token: text, last: false });
    };
    try {
      if (!runner) throw new Error("The agent runner isn't available.");
      const result = await runner.runExternal({
        agentId: live.agentId,
        conversationKey: `phone:${live.callId}`,
        author: { platform: "phone", id: live.userId ?? live.number, name: live.personName },
        prompt,
        formatting: SPOKEN_FORMATTING,
        noTools: !live.verified,
        source: "phone",
        ...(options.model ? { model: options.model } : {}),
        signal: controller.signal,
        onDelta: (delta) => speak(filter.push(delta)),
      });
      if (controller.signal.aborted) return;
      live.turns++;
      speak(filter.end());
      let end = filter.sawMarker;
      if (!spoken.trim()) {
        // The runner didn't stream: speak the final text in one piece.
        const final = stripEndMarker(result.text);
        end = final.end;
        speak(final.text);
      }
      this.send(live, { type: "text", token: "", last: true });
      live.run = undefined;
      if (entry.text) this.addTranscript(live, "agent", entry.text, entry.at);
      if (end) this.endCall(live, spoken);
    } catch (err) {
      if (controller.signal.aborted) return;
      live.run = undefined;
      this.log.error(`Agent reply on call ${live.callId} failed:`, err);
      if (entry.text) this.addTranscript(live, "agent", entry.text, entry.at);
      const apology = spokenApology(live.language);
      this.send(live, { type: "text", token: (spoken ? " " : "") + apology, last: true });
      this.addTranscript(live, "agent", apology);
      this.endCall(live, apology);
    }
  }

  /** The person spoke over the agent: stop the run and keep only what they heard. */
  private interrupt(live: LiveCall, heard: string | undefined): void {
    const run = live.run;
    if (!run) return;
    live.run = undefined;
    run.controller.abort();
    const text = (heard ?? run.entry.text).trim();
    if (text) this.addTranscript(live, "agent", text, run.entry.at);
  }

  private timeUp(live: LiveCall): void {
    if (live.finished || live.ending) return;
    live.run?.controller.abort();
    live.run = undefined;
    const text = spokenTimeUp(live.language);
    this.send(live, { type: "text", token: text, last: true });
    this.addTranscript(live, "agent", text);
    this.endCall(live, text);
  }

  /** End the call after the goodbye has been spoken. */
  private endCall(live: LiveCall, lastSpoken: string): void {
    if (live.ending || live.finished) return;
    live.ending = true;
    const delay = this.opts.endDelayMs ? this.opts.endDelayMs(lastSpoken) : speechDurationMs(lastSpoken);
    this.later(live, delay, () => {
      this.send(live, { type: "end", handoffData: JSON.stringify({ reason: "agent-ended" }) });
      // If the provider doesn't report back, hang up through the API and close the record.
      this.later(live, 15_000, () => {
        if (live.finished) return;
        const sid = this.calls.get(live.callId)?.provider_call_id;
        const provider = this.provider().provider;
        if (sid && provider) provider.hangup(sid).catch((err) => this.log.warn(`Hang-up of call ${live.callId} failed: ${(err as Error).message}`));
        this.finish(live, "completed");
      });
    });
  }

  private later(live: LiveCall, ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      live.timers.delete(timer);
      fn();
    }, ms);
    timer.unref();
    live.timers.add(timer);
  }

  private addTranscript(live: LiveCall, speaker: TranscriptEntry["speaker"], text: string, at = new Date().toISOString()): void {
    live.transcript.push({ speaker, text, at });
    this.calls.setTranscript(live.callId, live.transcript);
  }

  // ------------------------------------------------------------ status, end, events

  private updateStatus(callId: string, status: CallStatus): void {
    const before = this.calls.get(callId);
    const after = this.calls.setStatus(callId, status);
    if (after && before && after.status !== before.status) this.emit(after);
  }

  /** The call is over: store the final state, tell people, and post a summary. */
  private finish(live: LiveCall, status?: CallStatus): void {
    if (live.finished) return;
    live.finished = true;
    for (const timer of live.timers) clearTimeout(timer);
    live.timers.clear();
    live.run?.controller.abort();
    live.run = undefined;
    if (live.socket && live.socket.readyState <= 1) live.socket.close(1000, "Call ended");
    live.socket = undefined;
    this.live.delete(live.callId);

    const row = this.calls.get(live.callId);
    if (!row) return;
    this.calls.setTranscript(live.callId, live.transcript);
    const final = status ?? (FINAL_STATUSES.has(row.status) ? row.status : row.status === "in-progress" ? "completed" : "failed");
    this.updateStatus(live.callId, final);
    const ended = this.calls.get(live.callId)!;
    if (live.channelId && !this.closed) {
      this.postSummary(live, ended).catch((err) => this.log.error(`Posting the summary of call ${live.callId} failed:`, err));
    }
  }

  private async postSummary(live: LiveCall, row: PhoneCallRow): Promise<void> {
    const channelId = live.channelId!;
    if (!this.ctx.channels.getRow(channelId) || !this.ctx.agents.get(live.agentId)) return;
    const seconds = row.ended_at ? Math.max(0, Math.round((Date.parse(row.ended_at) - Date.parse(row.started_at)) / 1000)) : 0;
    const duration = seconds >= 60 ? `${Math.floor(seconds / 60)} min ${seconds % 60} s` : `${seconds} s`;
    const spokeWithPerson = live.transcript.some((t) => t.speaker === "person");
    let text: string;
    if (row.status === "no-answer") text = `I called ${live.personName} about "${live.reason}", but there was no answer.`;
    else if (row.status === "busy") text = `I called ${live.personName} about "${live.reason}", but the line was busy.`;
    else if (row.status === "failed") text = `My call to ${live.personName} about "${live.reason}" didn't go through.`;
    else if (!spokeWithPerson) text = `I called ${live.personName} (${duration}). They didn't say anything.`;
    else {
      const summary = await this.summarize(live).catch((err) => {
        this.log.warn(`Call summary for ${live.callId} failed: ${(err as Error).message}`);
        return null;
      });
      const fallback = live.transcript
        .slice(-6)
        .map((t) => `${t.speaker === "agent" ? "Me" : live.personName}: ${t.text}`)
        .join("\n");
      text = `**Phone call with ${live.personName}** (${duration})\n\n${summary || fallback}`;
    }
    this.ctx.messages.createAgentMessage(channelId, live.agentId, null, "complete", text);
  }

  private async summarize(live: LiveCall): Promise<string | null> {
    const runner = (this.ctx as Partial<ServerContext>).runner;
    if (!runner) return null;
    const result = await runner.runExternal({
      agentId: live.agentId,
      conversationKey: `phone:${live.callId}`,
      author: { platform: "phone", id: live.userId ?? live.number, name: live.personName },
      prompt:
        "The phone call has ended. Write a short summary of it for the workspace chat: what was discussed and anything agreed or left to do. One to three sentences, no greeting.",
      formatting: "chat message: markdown allowed, one to three sentences",
      noTools: !live.verified,
      source: "phone",
      signal: AbortSignal.timeout(60_000),
    });
    return stripEndMarker(result.text).text.trim() || null;
  }

  private emit(row: PhoneCallRow): void {
    const recipients = new Set<string>();
    if (row.user_id) recipients.add(row.user_id);
    const agent = this.ctx.agents.get(row.agent_id);
    if (agent) recipients.add(agent.ownerId);
    for (const u of this.ctx.db.all<{ id: string }>("SELECT id FROM users WHERE role IN ('owner', 'admin') AND disabled_at IS NULL")) recipients.add(u.id);
    this.ctx.hub.toUsers(recipients, { type: "call.updated", call: callToDto(row) });
  }

  private sweep(): void {
    const now = Date.now();
    for (const live of this.live.values()) {
      if (!live.socket && now - live.createdAt > STALE_CALL_MS) this.finish(live);
    }
  }

  /** Server shutdown: stop runs and close sockets (calls in progress end). */
  close(): void {
    this.closed = true;
    clearInterval(this.sweeper);
    for (const live of [...this.live.values()]) {
      live.finished = true;
      for (const timer of live.timers) clearTimeout(timer);
      live.timers.clear();
      live.run?.controller.abort();
      live.socket?.close(1001, "Server shutting down");
    }
    this.live.clear();
  }
}
