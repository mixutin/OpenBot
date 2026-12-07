/**
 * ConversationRelay protocol helpers: message types, the "end the call"
 * marker filter for streamed replies, and the agent's first-turn prompt.
 *
 * Twilio -> server: setup, prompt, interrupt, dtmf, error.
 * Server -> Twilio: text (streamed tokens, last:true at the end of a reply), end.
 */
import { z } from "zod";
import { phraseLanguage } from "./twiml.js";

export const relayMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("setup"),
    callSid: z.string().max(100).optional(),
    sessionId: z.string().max(200).optional(),
    from: z.string().max(40).optional(),
    to: z.string().max(40).optional(),
    direction: z.string().max(40).optional(),
  }).loose(),
  z.object({
    type: z.literal("prompt"),
    voicePrompt: z.string().max(10_000),
    lang: z.string().max(20).optional(),
    last: z.boolean().optional(),
  }).loose(),
  z.object({
    type: z.literal("interrupt"),
    utteranceUntilInterrupt: z.string().max(10_000).optional(),
    durationUntilInterruptMs: z.number().optional(),
  }).loose(),
  z.object({ type: z.literal("dtmf"), digit: z.string().max(4) }).loose(),
  z.object({ type: z.literal("error"), description: z.string().max(2000).optional() }).loose(),
]);

export type RelayMessage = z.output<typeof relayMessageSchema>;

export type OutgoingRelayMessage =
  | { type: "text"; token: string; last: boolean; interruptible?: boolean }
  | { type: "end"; handoffData?: string };

/** The agent writes this at the end of its goodbye; it is never spoken. */
export const END_MARKER = "[END CALL]";

/**
 * Passes streamed text through, holding back anything that could be the
 * start of END_MARKER so the marker is never sent to text-to-speech.
 */
export class EndMarkerFilter {
  private pending = "";
  sawMarker = false;

  push(delta: string): string {
    if (this.sawMarker) return "";
    this.pending += delta;
    const at = this.pending.indexOf(END_MARKER);
    if (at >= 0) {
      this.sawMarker = true;
      const out = this.pending.slice(0, at);
      this.pending = "";
      return out;
    }
    let keep = 0;
    for (let k = Math.min(END_MARKER.length - 1, this.pending.length); k > 0; k--) {
      if (END_MARKER.startsWith(this.pending.slice(-k))) {
        keep = k;
        break;
      }
    }
    const out = this.pending.slice(0, this.pending.length - keep);
    this.pending = this.pending.slice(this.pending.length - keep);
    return out;
  }

  /** The reply is complete: release what was held back (unless it was the marker). */
  end(): string {
    const out = this.sawMarker ? "" : this.pending;
    this.pending = "";
    return out;
  }
}

/** Remove the marker from a complete reply. Returns the text to speak and whether the call should end. */
export function stripEndMarker(text: string): { text: string; end: boolean } {
  const at = text.indexOf(END_MARKER);
  if (at < 0) return { text, end: false };
  return { text: text.slice(0, at).trimEnd(), end: true };
}

export const SPOKEN_FORMATTING = "spoken reply: short plain sentences, no markdown, no lists, no code, no URLs read out";

export interface FirstTurnInput {
  direction: "outbound" | "inbound";
  personName: string;
  /** Inbound: whether the carrier verified the caller's number. Default true. */
  verified?: boolean;
  language: string;
  greeting: string;
  reason: string;
  context?: string;
  /** What the person said (or a note such as a pressed key). */
  said: string;
}

/** The first user turn of a call gives the agent the situation; later turns are just what the person said. */
export function firstTurnPrompt(input: FirstTurnInput): string {
  const lang = phraseLanguage(input.language) === "en" ? "English" : "Finnish";
  const lines = [
    "You are on a live phone call. The person's speech is transcribed for you, and your reply is spoken aloud with text-to-speech.",
    input.direction === "outbound"
      ? `You called ${input.personName}.`
      : input.verified === false
        ? `Someone called you from the phone number on ${input.personName}'s profile. Caller ID can be faked and this call isn't verified, so you don't know that it is ${input.personName}: don't share anything private about the workspace or its people, and you have no tools in this call.`
        : `${input.personName} called you.`,
  ];
  if (input.reason) lines.push(`Why you called: ${input.reason}`);
  if (input.context) lines.push(`Workspace context:\n${input.context}`);
  lines.push(
    `They have already heard your greeting: "${input.greeting}"`,
    `Speak ${lang} unless the person switches language; then follow them.`,
    "Keep each reply short: one to three spoken sentences. Write numbers, dates and times the way they are said. Never read out links, code, file paths or lists.",
    "Transcription can mishear words. If something is unclear, ask a short question.",
    "If something needs longer work, tell them you will follow up in the workspace chat after the call.",
    `When the conversation is finished (they say goodbye, or everything is done), say a short goodbye and end that reply with ${END_MARKER}. Never write ${END_MARKER} at any other time.`,
    "",
    `They said: ${input.said}`,
  );
  return lines.join("\n");
}

/** Rough time text-to-speech needs to say a text, so the call isn't cut off mid-goodbye. */
export function speechDurationMs(text: string): number {
  return Math.min(20_000, 1500 + text.length * 70);
}
