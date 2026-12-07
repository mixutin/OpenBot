import { useEffect, useMemo, useState } from "react";
import { MODEL_CHOICES } from "@openbot/shared";
import { api, errorMessage, type PhoneOptions, type PhoneOptionsPatch, type PhoneSettings } from "../api/client";
import { Field } from "../components/Field";
import { Icon } from "../components/Icon";
import { setState, toast, useStore } from "../state/store";
import { Card } from "./SettingsView";

export const PHONE_DOCS = "https://github.com/mixutin/OpenBot/blob/main/docs/phone.md";

const LANGUAGES = [
  ["fi-FI", "Finnish"],
  ["sv-SE", "Swedish"],
  ["en-US", "English (US)"],
  ["en-GB", "English (UK)"],
  ["de-DE", "German"],
  ["multi", "Detect automatically"],
] as const;

const TTS = ["Google", "Amazon", "ElevenLabs"];
const STT = ["Google", "Deepgram"];

/** Fallback help, used when the server doesn't send its own. */
const HELP: Record<keyof PhoneOptions, string> = {
  inboundAgentId: "Answers when a member calls the workspace number. Callers whose number isn't on a member's profile hear a short message and the call ends.",
  model: "A faster model gives snappier calls because the agent starts speaking sooner.",
  language: "Speech language. Detect automatically works with Deepgram or ElevenLabs only.",
  ttsProvider: "Who speaks the agent's replies.",
  voice: "For example fi-FI-Wavenet-A with Google. Finnish voices differ a lot, so try a few.",
  transcriptionProvider: "Who turns the caller's speech into text.",
  speechModel: "Optional, for example telephony (Google) or nova-3-general (Deepgram).",
  maxCallMinutes: "The agent says goodbye when the time is up.",
  maxCallsPerAgentPerHour: "Stops an agent from calling in a loop.",
};

export function PhoneStatusNotice({ phone }: { phone: PhoneSettings }) {
  if (phone.provider === "none") return null;
  if (phone.configured) {
    return (
      <div className="notice notice-success phone-notice" role="status">
        <Icon name="check" size={18} />
        <span>Ready. AI employees with phone access call from {phone.number || "the workspace number"}.</span>
      </div>
    );
  }
  return (
    <div className="notice notice-warn phone-notice" role="status">
      <Icon name="alert" size={18} />
      <span>
        <strong>Calls can't be placed yet.</strong> {phone.reason ?? "Finish the settings below."}
      </span>
    </div>
  );
}

export function WebhookField({ url }: { url: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      toast("Webhook URL copied.", "success");
    } catch {
      toast("Could not copy. Select the URL and copy it yourself.", "error");
    }
  };
  return (
    <div className="phone-webhook">
    <Field
      label="Voice webhook"
      help="For calls to the workspace number: in the Twilio Console, open the number and set A call comes in to this URL with method POST. Outgoing calls need nothing in the Console."
    >
      {(p) => (
        <div className="input-with-action">
          <input {...p} className="input input-mono" readOnly value={url} onFocus={(e) => e.currentTarget.select()} />
          <button type="button" className="btn" onClick={() => void copy()}>
            <Icon name="copy" size={16} />
            Copy
          </button>
        </div>
      )}
    </Field>
    </div>
  );
}

type Form = Record<keyof PhoneOptions, string>;

function toForm(o: PhoneOptions): Form {
  return {
    inboundAgentId: o.inboundAgentId ?? "",
    model: o.model ?? "",
    language: o.language ?? "fi-FI",
    ttsProvider: o.ttsProvider ?? "",
    voice: o.voice ?? "",
    transcriptionProvider: o.transcriptionProvider ?? "",
    speechModel: o.speechModel ?? "",
    maxCallMinutes: String(o.maxCallMinutes ?? 15),
    maxCallsPerAgentPerHour: String(o.maxCallsPerAgentPerHour ?? 10),
  };
}

export function PhoneOptionsCard({ phone, onSaved }: { phone: PhoneSettings; onSaved: (p: PhoneSettings) => void }) {
  const agentsById = useStore((s) => s.agents);
  const agents = useMemo(() => Object.values(agentsById).sort((a, b) => a.name.localeCompare(b.name)), [agentsById]);
  const [form, setForm] = useState<Form>(() => toForm(phone.options));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => setForm(toForm(phone.options)), [phone.options]);

  // Short local texts keep the two-column rows even; the server's texts cover options this client doesn't know.
  const help = (k: keyof PhoneOptions) => HELP[k] ?? phone.help?.[k];
  const set = (k: keyof PhoneOptions, v: string) => {
    setError(null);
    setForm((f) => ({ ...f, [k]: v }));
  };
  const initial = toForm(phone.options);
  const knownModel = !form.model || MODEL_CHOICES.some((m) => m.id === form.model);

  const save = async () => {
    const patch: PhoneOptionsPatch = {};
    for (const k of Object.keys(form) as (keyof PhoneOptions)[]) {
      if (form[k] === initial[k]) continue;
      if (k === "maxCallMinutes" || k === "maxCallsPerAgentPerHour") {
        const n = Number(form[k]);
        const max = k === "maxCallMinutes" ? 120 : 100;
        if (!Number.isInteger(n) || n < 1 || n > max) {
          setError(k === "maxCallMinutes" ? "Longest call: enter whole minutes from 1 to 120." : "Calls per hour: enter a whole number from 1 to 100.");
          return;
        }
        patch[k] = n;
      } else patch[k] = form[k].trim();
    }
    if (!Object.keys(patch).length) {
      toast("Nothing to save.");
      return;
    }
    setBusy(true);
    try {
      const next = await api.updatePhoneSettings(patch);
      onSaved(next);
      setState((st) => (st.boot ? { boot: { ...st.boot, features: { ...st.boot.features, phone: next.configured } } } : {}));
      toast("Call options saved.", "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card title="Call options" sub="How calls sound and who answers the workspace number." busy={busy} onSave={() => void save()}>
      <Field label="Answers incoming calls" help={help("inboundAgentId")}>
        {(p) => (
          <select {...p} className="select" value={form.inboundAgentId} onChange={(e) => set("inboundAgentId", e.target.value)}>
            <option value="">Nobody: callers hear a members-only message</option>
            {agents.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
                {a.title ? `, ${a.title}` : ""}
              </option>
            ))}
            {form.inboundAgentId && !agentsById[form.inboundAgentId] ? <option value={form.inboundAgentId}>Removed AI employee</option> : null}
          </select>
        )}
      </Field>
      <div className="field-row">
        <Field label="Language" help={help("language")}>
          {(p) => (
            <select {...p} className="select" value={form.language} onChange={(e) => set("language", e.target.value)}>
              {LANGUAGES.map(([v, l]) => (
                <option key={v} value={v}>
                  {l} ({v})
                </option>
              ))}
              {!LANGUAGES.some(([v]) => v === form.language) ? <option value={form.language}>{form.language}</option> : null}
            </select>
          )}
        </Field>
        <Field label="Model for calls" help={help("model")}>
          {(p) => (
            <select {...p} className="select" value={form.model} onChange={(e) => set("model", e.target.value)}>
              <option value="">Each agent's own model</option>
              {MODEL_CHOICES.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
              {!knownModel ? <option value={form.model}>{form.model}</option> : null}
            </select>
          )}
        </Field>
      </div>
      <div className="field-row">
        <Field label="Voice provider" help={help("ttsProvider")}>
          {(p) => (
            <select {...p} className="select" value={form.ttsProvider} onChange={(e) => set("ttsProvider", e.target.value)}>
              {!form.ttsProvider ? <option value="">Provider default</option> : null}
              {TTS.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Voice" help={help("voice")}>
          {(p) => <input {...p} className="input" value={form.voice} placeholder="fi-FI-Wavenet-A" spellCheck={false} onChange={(e) => set("voice", e.target.value)} />}
        </Field>
      </div>
      <div className="field-row">
        <Field label="Speech recognition" help={help("transcriptionProvider")}>
          {(p) => (
            <select {...p} className="select" value={form.transcriptionProvider} onChange={(e) => set("transcriptionProvider", e.target.value)}>
              {!form.transcriptionProvider ? <option value="">Provider default</option> : null}
              {STT.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Speech model" note="optional" help={help("speechModel")}>
          {(p) => <input {...p} className="input" value={form.speechModel} placeholder="telephony" spellCheck={false} onChange={(e) => set("speechModel", e.target.value)} />}
        </Field>
      </div>
      <div className="field-row">
        <Field label="Longest call" note="minutes" help={help("maxCallMinutes")}>
          {(p) => <input {...p} className="input" type="number" min={1} max={120} value={form.maxCallMinutes} onChange={(e) => set("maxCallMinutes", e.target.value)} />}
        </Field>
        <Field label="Calls per agent per hour" help={help("maxCallsPerAgentPerHour")}>
          {(p) => (
            <input {...p} className="input" type="number" min={1} max={100} value={form.maxCallsPerAgentPerHour} onChange={(e) => set("maxCallsPerAgentPerHour", e.target.value)} />
          )}
        </Field>
      </div>
      {error ? (
        <div className="notice notice-danger" role="alert" style={{ marginTop: 16 }}>
          <Icon name="alert" size={18} />
          <span>{error}</span>
        </div>
      ) : null}
    </Card>
  );
}
