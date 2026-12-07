import { useEffect, useState, type ReactNode } from "react";
import { MODEL_CHOICES, type Settings } from "@openbot/shared";
import { api, errorMessage, type PhoneSettings } from "../api/client";
import { Field } from "../components/Field";
import { Icon } from "../components/Icon";
import { ViewHeader } from "../components/ViewHeader";
import { openDialog, setState, toast, useStore } from "../state/store";
import { PhoneOptionsCard, PhoneStatusNotice, PHONE_DOCS, WebhookField } from "./PhoneSettings";

export function Card({
  title,
  sub,
  children,
  onSave,
  busy,
  saveLabel = "Save",
  footStart,
}: {
  title: string;
  sub: ReactNode;
  children: ReactNode;
  onSave: () => void;
  busy: boolean;
  saveLabel?: string;
  footStart?: ReactNode;
}) {
  return (
    <form
      className="card"
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
    >
      <div className="card-head card-head-stack">
        <h2 className="card-title">{title}</h2>
        <p className="card-sub">{sub}</p>
      </div>
      <div className="card-body">{children}</div>
      <div className="card-foot">
        {footStart ? <div style={{ marginRight: "auto" }}>{footStart}</div> : null}
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>
          {busy ? <span className="spinner" /> : null}
          {saveLabel}
        </button>
      </div>
    </form>
  );
}

function SecretState({ set, label }: { set: boolean; label: string }) {
  return set ? (
    <span className="secret-state">
      <Icon name="check" size={16} />
      {label}
    </span>
  ) : null;
}

export function SettingsView() {
  const me = useStore((s) => s.me);
  const isAdmin = me?.role === "owner" || me?.role === "admin";
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const [workspaceName, setWorkspaceName] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [hopLimit, setHopLimit] = useState(4);
  const [apiKey, setApiKey] = useState("");
  const [provider, setProvider] = useState<Settings["phone"]["provider"]>("none");
  const [number, setNumber] = useState("");
  const [accountSid, setAccountSid] = useState("");
  const [authToken, setAuthToken] = useState("");
  const [phoneApiKey, setPhoneApiKey] = useState("");
  const [phone, setPhone] = useState<PhoneSettings | null>(null);

  const loadPhone = () =>
    api
      .phoneSettings()
      .then(setPhone)
      .catch(() => setPhone(null));

  const apply = (s: Settings) => {
    setSettings(s);
    setWorkspaceName(s.workspaceName);
    setDefaultModel(s.defaultModel);
    setHopLimit(s.agentHopLimit);
    setProvider(s.phone.provider);
    setNumber(s.phone.number);
  };

  useEffect(() => {
    if (!isAdmin) return;
    api
      .settings()
      .then(apply)
      .catch((err) => setError(errorMessage(err)));
    void loadPhone();
  }, [isAdmin]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async (section: string, input: Parameters<typeof api.updateSettings>[0], done?: () => void) => {
    setBusy(section);
    try {
      const s = await api.updateSettings(input);
      apply(s);
      setState((st) =>
        st.boot
          ? {
              boot: {
                ...st.boot,
                workspaceName: s.workspaceName,
                features: { ...st.boot.features, anthropicKey: s.anthropicKeySet, phone: s.phone.configured },
              },
            }
          : {},
      );
      done?.();
      if (input.phone) void loadPhone();
      toast("Settings saved.", "success");
    } catch (err) {
      toast(`Settings not saved: ${errorMessage(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  if (!isAdmin) {
    return (
      <div className="view">
        <ViewHeader title="Workspace settings" />
        <div className="view-center">
          <div className="empty">
            <p className="empty-title">Only admins can change workspace settings</p>
            <p className="empty-body">Ask the workspace owner if something needs to change.</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="view">
      <ViewHeader title="Workspace settings" />
      <div className="view-scroll">
        <div className="view-content view-content-narrow">
          {error ? (
            <div className="notice notice-danger" role="alert">
              <Icon name="alert" size={18} />
              <span>{error}</span>
            </div>
          ) : null}
          {!settings && !error ? <p className="help">Loading settings</p> : null}
          {settings ? (
            <>
              <Card
                title="Workspace"
                sub="The basics everyone sees, and defaults for new AI employees."
                busy={busy === "general"}
                onSave={() => void save("general", { workspaceName: workspaceName.trim(), defaultModel, agentHopLimit: hopLimit })}
              >
                <Field label="Workspace name">{(p) => <input {...p} className="input" value={workspaceName} onChange={(e) => setWorkspaceName(e.target.value)} />}</Field>
                <div className="field-row">
                  <Field label="Default model" help="Used for new AI employees. Each one can override it.">
                    {(p) => (
                      <select {...p} className="select" value={defaultModel} onChange={(e) => setDefaultModel(e.target.value)}>
                        {MODEL_CHOICES.map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
                      </select>
                    )}
                  </Field>
                  <Field label="Agent hop limit" help="How many times AI employees can reply to each other after one message from a person.">
                    {(p) => (
                      <input
                        {...p}
                        className="input"
                        type="number"
                        min={0}
                        max={20}
                        value={hopLimit}
                        onChange={(e) => setHopLimit(Math.max(0, Math.min(20, Number(e.target.value) || 0)))}
                      />
                    )}
                  </Field>
                </div>
              </Card>

              <Card
                title="Anthropic API key"
                sub="Powers every AI employee. The key stays on the server: agents get a proxy token instead, and usage is metered per person and per agent."
                busy={busy === "key"}
                saveLabel={settings.anthropicKeySet ? "Replace key" : "Save key"}
                footStart={
                  settings.anthropicKeySet ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost"
                      onClick={() =>
                        openDialog({
                          kind: "confirm",
                          title: "Remove the API key?",
                          body: "AI employees stop working until a new key is saved.",
                          confirmLabel: "Remove key",
                          danger: true,
                          onConfirm: () => save("key", { anthropicApiKey: "" }),
                        })
                      }
                    >
                      Remove key
                    </button>
                  ) : null
                }
                onSave={() => {
                  if (!apiKey.trim()) return toast("Paste a key first. Keys start with sk-ant-.", "error");
                  void save("key", { anthropicApiKey: apiKey.trim() }, () => setApiKey(""));
                }}
              >
                <Field
                  label="API key"
                  help={
                    <>
                      Create one in the Anthropic Console under API keys. <SecretState set={settings.anthropicKeySet} label="Key saved" />
                    </>
                  }
                >
                  {(p) => (
                    <input
                      {...p}
                      className="input"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={apiKey}
                      placeholder={settings.anthropicKeySet ? "Saved. Paste a new key to replace it" : "sk-ant-..."}
                      onChange={(e) => setApiKey(e.target.value)}
                    />
                  )}
                </Field>
              </Card>

              <Card
                title="Phone calls"
                sub="Lets AI employees with phone access call members, for example to ask for a decision or report back when a long task is done. Needs an account with a telephony provider."
                busy={busy === "phone"}
                footStart={
                  <a className="btn btn-sm btn-ghost card-foot-link" href={PHONE_DOCS} target="_blank" rel="noreferrer">
                    Setup guide
                    <Icon name="external" size={14} />
                  </a>
                }
                onSave={() =>
                  void save(
                    "phone",
                    {
                      phone: {
                        provider,
                        number: number.trim(),
                        ...(accountSid ? { accountSid } : {}),
                        ...(authToken ? { authToken } : {}),
                        ...(phoneApiKey ? { apiKey: phoneApiKey } : {}),
                      },
                    },
                    () => {
                      setAccountSid("");
                      setAuthToken("");
                      setPhoneApiKey("");
                    },
                  )
                }
              >
                {phone ? <PhoneStatusNotice phone={phone} /> : null}
                <div className="field-row">
                  <Field label="Provider">
                    {(p) => (
                      <select {...p} className="select" value={provider} onChange={(e) => setProvider(e.target.value as Settings["phone"]["provider"])}>
                        <option value="none">Off</option>
                        <option value="twilio">Twilio</option>
                        <option value="telnyx">Telnyx</option>
                      </select>
                    )}
                  </Field>
                  <Field label="Phone number" help="The number calls come from, in international format.">
                    {(p) => (
                      <input {...p} className="input" type="tel" value={number} disabled={provider === "none"} placeholder="+358401234567" onChange={(e) => setNumber(e.target.value)} />
                    )}
                  </Field>
                </div>
                {provider === "twilio" ? (
                  <div className="field-row">
                    <Field label="Account SID">
                      {(p) => (
                        <input {...p} className="input" autoComplete="off" spellCheck={false} value={accountSid} placeholder={settings.phone.configured ? "Saved" : "AC..."} onChange={(e) => setAccountSid(e.target.value)} />
                      )}
                    </Field>
                    <Field label="Auth token">
                      {(p) => (
                        <input
                          {...p}
                          className="input"
                          type="password"
                          autoComplete="off"
                          value={authToken}
                          placeholder={settings.phone.configured ? "Saved. Type to replace" : ""}
                          onChange={(e) => setAuthToken(e.target.value)}
                        />
                      )}
                    </Field>
                  </div>
                ) : null}
                {provider === "telnyx" ? (
                  <Field label="API key">
                    {(p) => (
                      <input
                        {...p}
                        className="input"
                        type="password"
                        autoComplete="off"
                        value={phoneApiKey}
                        placeholder={settings.phone.configured ? "Saved. Type to replace" : "KEY..."}
                        onChange={(e) => setPhoneApiKey(e.target.value)}
                      />
                    )}
                  </Field>
                ) : null}
                {provider !== "none" ? (
                  <p className="help" style={{ marginTop: 12 }}>
                    {settings.phone.configured ? <SecretState set label="Credentials saved" /> : "Credentials are write-only: once saved, they are never shown again."}
                  </p>
                ) : null}
                {phone?.webhooks && phone.provider === "twilio" && provider === "twilio" ? <WebhookField url={phone.webhooks.voice} /> : null}
              </Card>

              {phone && settings.phone.provider !== "none" ? <PhoneOptionsCard phone={phone} onSaved={setPhone} /> : null}
            </>
          ) : null}
        </div>
      </div>
    </div>
  );
}
