/**
 * Phone settings beyond the provider credentials (which live in
 * ctx.settings.phoneConfig(), encrypted). These are not secret and are
 * stored under the "phone.options" settings key.
 */
import { z } from "zod";
import type { SettingsService } from "../settings/service.js";

export const OPTIONS_KEY = "phone.options";

export interface PhoneOptions {
  /** Agent that answers calls to the workspace number. Unset: inbound calls are turned away politely. */
  inboundAgentId?: string;
  /** Claude model for phone conversations. Unset: each agent's own model. */
  model?: string;
  /** Speech language (BCP 47), e.g. "fi-FI", "en-US" or "multi" (automatic, Deepgram/ElevenLabs only). */
  language: string;
  /** Text-to-speech provider: "Google", "Amazon" or "ElevenLabs". */
  ttsProvider?: string;
  /** Voice name or id for the text-to-speech provider. */
  voice?: string;
  /** Speech-to-text provider: "Google" or "Deepgram". */
  transcriptionProvider?: string;
  /** Speech-to-text model, e.g. "telephony" (Google) or "nova-3-general" (Deepgram). */
  speechModel?: string;
  /** Longest call in minutes; the agent says goodbye and the call ends after this. */
  maxCallMinutes: number;
  /** Most outbound calls one agent may place per hour (guards against an agent calling in a loop). */
  maxCallsPerAgentPerHour: number;
}

export const DEFAULT_OPTIONS: PhoneOptions = {
  language: "fi-FI",
  ttsProvider: "Google",
  voice: "fi-FI-Wavenet-A",
  transcriptionProvider: "Google",
  maxCallMinutes: 15,
  maxCallsPerAgentPerHour: 10,
};

/** Shown next to the fields in the settings UI (GET /api/settings/phone returns it). */
export const OPTIONS_HELP: Record<keyof PhoneOptions, string> = {
  inboundAgentId: "The agent that answers when a member calls the workspace number. Callers whose number isn't on a member's profile hear a short message and the call ends.",
  model:
    "Claude model for phone calls. Leave empty to use each agent's own model (default Opus). A faster, smaller model gives snappier calls because the agent starts speaking sooner.",
  language: "Speech language, e.g. fi-FI or en-US. \"multi\" detects the language automatically with Deepgram or ElevenLabs.",
  ttsProvider: "Text-to-speech provider in Twilio ConversationRelay: Google, Amazon or ElevenLabs.",
  voice: "Voice for the text-to-speech provider, e.g. fi-FI-Wavenet-A for Google. Test a few: Finnish voices differ a lot.",
  transcriptionProvider: "Speech-to-text provider: Google or Deepgram.",
  speechModel: "Optional speech-to-text model, e.g. telephony (Google) or nova-3-general (Deepgram).",
  maxCallMinutes: "Longest call in minutes.",
  maxCallsPerAgentPerHour: "Most outbound calls one agent may place per hour.",
};

const optional = (max: number, pattern = /^[\w .:/+-]*$/) =>
  z
    .string()
    .trim()
    .max(max)
    .regex(pattern, "Use letters, numbers, dashes, dots and underscores only.")
    .optional();

/** PATCH /api/settings/phone body. An empty string clears a field (the attribute is then left out of the TwiML). */
export const optionsPatchSchema = z
  .object({
    inboundAgentId: optional(40),
    model: z
      .string()
      .trim()
      .regex(/^([a-zA-Z0-9][a-zA-Z0-9._:\-[\]]{0,99})?$/, "Enter a model id, or leave it empty to use each agent's model.")
      .optional(),
    language: z
      .string()
      .trim()
      .regex(/^([a-z]{2,3}(-[A-Za-z0-9]{2,8})*|multi)$/, "Enter a language code like fi-FI or en-US.")
      .optional(),
    ttsProvider: optional(40),
    voice: optional(100),
    transcriptionProvider: optional(40),
    speechModel: optional(60),
    maxCallMinutes: z.number().int().min(1).max(120).optional(),
    maxCallsPerAgentPerHour: z.number().int().min(1).max(100).optional(),
  })
  .strict();

export type PhoneOptionsPatch = z.output<typeof optionsPatchSchema>;

export function readOptions(settings: SettingsService): PhoneOptions {
  const stored = settings.getValue<Partial<PhoneOptions>>(OPTIONS_KEY, {});
  return { ...DEFAULT_OPTIONS, ...stored };
}

export function writeOptions(settings: SettingsService, patch: PhoneOptionsPatch): PhoneOptions {
  const next: Record<string, unknown> = { ...readOptions(settings) };
  for (const [key, value] of Object.entries(patch)) {
    // "" is kept (not deleted) so a cleared field doesn't fall back to its default.
    if (value !== undefined) next[key] = value;
  }
  if (!next.language) next.language = DEFAULT_OPTIONS.language;
  settings.setValue(OPTIONS_KEY, next);
  return readOptions(settings);
}
