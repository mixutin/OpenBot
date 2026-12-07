/**
 * TwiML (Twilio's call instructions, XML). Telnyx TeXML accepts the same
 * <Connect><ConversationRelay> shape, so these builders are meant to be shared.
 */
import type { PhoneOptions } from "./options.js";

export function xmlEscape(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;")
    // Characters XML 1.0 doesn't allow at all.
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

function attrs(values: Record<string, string | undefined>): string {
  return Object.entries(values)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => ` ${k}="${xmlEscape(v!)}"`)
    .join("");
}

const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>';

export interface RelayTwimlInput {
  /** wss:// URL of the relay WebSocket, including its one-time token. */
  relayUrl: string;
  /** URL Twilio posts to when the relay session ends. */
  actionUrl?: string;
  /** First thing the caller hears. */
  welcomeGreeting: string;
  options: Pick<PhoneOptions, "language" | "ttsProvider" | "voice" | "transcriptionProvider" | "speechModel">;
  /** Custom parameters passed to the relay in the "setup" message. */
  parameters?: Record<string, string>;
}

/** <Connect><ConversationRelay>: Twilio does speech-to-text and text-to-speech, the agent answers over the WebSocket. */
export function relayTwiml(input: RelayTwimlInput): string {
  const o = input.options;
  const params = Object.entries(input.parameters ?? {})
    .map(([name, value]) => `<Parameter${attrs({ name, value })}/>`)
    .join("");
  const relay = `<ConversationRelay${attrs({
    url: input.relayUrl,
    welcomeGreeting: input.welcomeGreeting,
    welcomeGreetingInterruptible: "any",
    language: o.language,
    ttsProvider: o.ttsProvider,
    voice: o.voice,
    transcriptionProvider: o.transcriptionProvider,
    speechModel: o.speechModel,
    interruptible: "any",
    dtmfDetection: "true",
  })}>${params}</ConversationRelay>`;
  return `${DECLARATION}<Response><Connect${attrs({ action: input.actionUrl })}>${relay}</Connect></Response>`;
}

/** Speak a short message (one <Say> per language) and hang up. */
export function sayAndHangupTwiml(lines: { text: string; language: string }[]): string {
  const says = lines.map((l) => `<Say${attrs({ language: l.language })}>${xmlEscape(l.text)}</Say>`).join("");
  return `${DECLARATION}<Response>${says}<Hangup/></Response>`;
}

export function hangupTwiml(): string {
  return `${DECLARATION}<Response><Hangup/></Response>`;
}

/** Spoken languages we have built-in phrases for. */
type Lang = "fi" | "en";

export function phraseLanguage(language: string): Lang {
  return language.toLowerCase().startsWith("en") ? "en" : "fi";
}

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? "";
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const at = cut.lastIndexOf(" ");
  return (at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[,.;:!?-]+$/, "") + "…";
}

/**
 * The welcome greeting of an outbound call. It says that this is an AI
 * assistant (EU AI Act Art. 50 transparency) and why it calls.
 */
export function outboundGreeting(opts: { language: string; personName: string; agentName: string; workspaceName: string; reason: string }): string {
  const name = firstName(opts.personName);
  const reason = clip(opts.reason, 220);
  if (phraseLanguage(opts.language) === "en") {
    return `Hi${name ? ` ${name}` : ""}, this is ${opts.agentName}, the AI assistant from ${opts.workspaceName}. ${reason ? `I'm calling about this: ${reason}` : "I have something to tell you."}`;
  }
  return `Hei${name ? ` ${name}` : ""}, tässä ${opts.agentName}, ${opts.workspaceName}-työtilan tekoälyavustaja. ${reason ? `Soitan tästä asiasta: ${reason}` : "Minulla on sinulle asiaa."}`;
}

export function inboundGreeting(opts: { language: string; personName: string; agentName: string; workspaceName: string }): string {
  const name = firstName(opts.personName);
  if (phraseLanguage(opts.language) === "en") {
    return `Hi${name ? ` ${name}` : ""}, this is ${opts.agentName}, the AI assistant from ${opts.workspaceName}. How can I help?`;
  }
  return `Hei${name ? ` ${name}` : ""}, tässä ${opts.agentName}, ${opts.workspaceName}-työtilan tekoälyavustaja. Miten voin auttaa?`;
}

/** Inbound callers who aren't members (or when no agent answers the number). */
export function rejectInboundTwiml(): string {
  return sayAndHangupTwiml([
    { text: "Pahoittelut, tähän numeroon voivat soittaa vain työtilan jäsenet. Kiitos soitostasi.", language: "fi-FI" },
    { text: "Sorry, this number only takes calls from workspace members. Thank you for calling.", language: "en-US" },
  ]);
}

/** When a call can't continue (unknown or ended call, server problem). */
export function unavailableTwiml(language: string): string {
  return phraseLanguage(language) === "en"
    ? sayAndHangupTwiml([{ text: "Sorry, this call can't be connected right now. Goodbye.", language: "en-US" }])
    : sayAndHangupTwiml([{ text: "Pahoittelut, puhelua ei voi nyt yhdistää. Näkemiin.", language: "fi-FI" }]);
}

export function spokenApology(language: string): string {
  return phraseLanguage(language) === "en"
    ? "Sorry, something went wrong on my side. Let's continue in the chat. Goodbye."
    : "Pahoittelut, minulla tuli tekninen ongelma. Jatketaan chatissa. Näkemiin.";
}

export function spokenTimeUp(language: string): string {
  return phraseLanguage(language) === "en"
    ? "We've reached the time limit for this call. Let's continue in the chat. Goodbye."
    : "Puhelun aikaraja tuli täyteen. Jatketaan chatissa. Näkemiin.";
}
