import { useEffect, useId, useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { MODEL_CHOICES, type AgentConnectorInput, type ConnectorConfig, type ConnectorPlatform } from "@openbot/shared";
import { api, errorMessage } from "../api/client";
import { Dialog } from "../components/Dialog";
import { Field, ToggleRow } from "../components/Field";
import { Icon } from "../components/Icon";
import { IdListInput } from "../components/IdListInput";
import { idError, MODEL_PATTERN, PLATFORM_NAME, PLATFORMS, type IdKind } from "../lib/connectors";
import { upsertConnector } from "../state/actions";
import { closeDialog, toast, useStore } from "../state/store";

const DOCS = "https://github.com/mixutin/OpenBot/blob/main/docs/connectors.md";

interface SecretField {
  key: string;
  label: string;
  placeholder: string;
  help: ReactNode;
}

const SECRETS: Record<ConnectorPlatform, SecretField[]> = {
  discord: [
    {
      key: "token",
      label: "Bot token",
      placeholder: "Paste the bot token",
      help: (
        <>
          In the{" "}
          <a className="link" href="https://discord.com/developers/applications" target="_blank" rel="noreferrer">
            Discord developer portal
          </a>
          , open your app, go to Bot and choose Reset Token. Turn on Message Content Intent on the same page.
        </>
      ),
    },
  ],
  telegram: [
    {
      key: "token",
      label: "Bot token",
      placeholder: "123456789:AAE...",
      help: (
        <>
          Send /newbot to{" "}
          <a className="link" href="https://t.me/BotFather" target="_blank" rel="noreferrer">
            @BotFather
          </a>{" "}
          in Telegram and paste the token it gives you.
        </>
      ),
    },
  ],
  slack: [
    {
      key: "botToken",
      label: "Bot token",
      placeholder: "xoxb-...",
      help: "Install App in your Slack app settings, then copy the Bot User OAuth Token.",
    },
    {
      key: "appToken",
      label: "App-level token",
      placeholder: "xapp-...",
      help: (
        <>
          Basic Information, App-Level Tokens, with the connections:write scope. Slack connects over Socket Mode, so no public URL is needed.{" "}
          <a className="link" href={`${DOCS}#slack`} target="_blank" rel="noreferrer">
            Set up the Slack app
          </a>
        </>
      ),
    },
  ],
};

const ID_HELP: Record<ConnectorPlatform, { user: { link: string; steps: ReactNode }; channel: { link: string; steps: ReactNode } }> = {
  discord: {
    user: {
      link: "How to copy a Discord user ID",
      steps: (
        <ol className="hint-steps">
          <li>In Discord, open User Settings, Advanced, and turn on Developer Mode.</li>
          <li>Right-click a name in the member list or on a message and choose Copy User ID.</li>
          <li>Paste it here. It's a number of 17-20 digits.</li>
        </ol>
      ),
    },
    channel: {
      link: "How to copy a channel ID",
      steps: <p>With Developer Mode on, right-click a channel and choose Copy Channel ID. Threads in a listed channel are included.</p>,
    },
  },
  telegram: {
    user: {
      link: "How to find a Telegram user ID",
      steps: (
        <ol className="hint-steps">
          <li>
            Message{" "}
            <a className="link" href="https://t.me/userinfobot" target="_blank" rel="noreferrer">
              @userinfobot
            </a>{" "}
            in Telegram. It replies with your ID.
          </li>
          <li>Ask the people you want to add to do the same and send you their IDs.</li>
        </ol>
      ),
    },
    channel: {
      link: "How to find a group chat ID",
      steps: <p>Add the bot to the group and send a message there; group chat IDs are negative numbers, like -1001234567890. Bots like @RawDataBot show the ID.</p>,
    },
  },
  slack: {
    user: {
      link: "How to copy a Slack member ID",
      steps: (
        <ol className="hint-steps">
          <li>Open the person's profile in Slack.</li>
          <li>Click the three dots and choose Copy member ID. It starts with U or W.</li>
        </ol>
      ),
    },
    channel: {
      link: "How to copy a channel ID",
      steps: <p>Open the channel, click its name to see the details, and copy the channel ID at the bottom. It starts with C.</p>,
    },
  },
};

type SecretState = { value: string; clear: boolean };

function IdField({
  label,
  platform,
  kind,
  value,
  onChange,
  help,
  hint,
}: {
  label: string;
  platform: ConnectorPlatform;
  kind: IdKind;
  value: string[];
  onChange: (ids: string[]) => void;
  help: ReactNode;
  hint?: { link: string; steps: ReactNode };
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const error = idError(platform, kind, value);
  const helpId = `${id}-help`;
  const errId = `${id}-err`;
  return (
    <div className="field">
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <IdListInput
        id={id}
        platform={platform}
        kind={kind}
        value={value}
        onChange={onChange}
        invalid={!!error}
        describedBy={[helpId, error ? errId : null].filter(Boolean).join(" ")}
      />
      {error ? (
        <p className="field-error" id={errId} role="alert">
          {error}
        </p>
      ) : null}
      <p className="help" id={helpId}>
        {help}
        {hint ? (
          <>
            {" "}
            <button type="button" className="link-btn" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
              {hint.link}
            </button>
          </>
        ) : null}
      </p>
      {hint && open ? <div className="hint-box">{hint.steps}</div> : null}
    </div>
  );
}

export function ConnectorDialog({ agentId, connectorId }: { agentId: string; connectorId?: string }) {
  const agent = useStore((s) => s.agents[agentId]);
  const existing = useStore((s) => (connectorId ? s.connectors[connectorId] : undefined));
  const allConnectors = useStore((s) => s.connectors);
  const taken = useMemo(() => Object.values(allConnectors).filter((c) => c.agentId === agentId).map((c) => c.platform), [allConnectors, agentId]);
  const editing = !!existing;
  // The bot was removed (here or by someone else) while this dialog was open: don't fall back to "add".
  const gone = !!connectorId && !existing;
  useEffect(() => {
    if (!gone) return;
    toast("That bot was removed.", "error");
    closeDialog();
  }, [gone]);

  const [platform, setPlatform] = useState<ConnectorPlatform>(existing?.platform ?? PLATFORMS.find((p) => !taken.includes(p)) ?? "discord");
  const [secrets, setSecrets] = useState<Record<string, SecretState>>({});
  const [users, setUsers] = useState<string[]>(existing?.config.allowedUserIds ?? []);
  const [channels, setChannels] = useState<string[]>(existing?.config.allowedChannelIds ?? []);
  const [requireMention, setRequireMention] = useState(existing?.config.requireMention !== false);
  const initialModel = existing?.config.model ?? "";
  const known = !initialModel || MODEL_CHOICES.some((m) => m.id === initialModel);
  const [modelChoice, setModelChoice] = useState(known ? initialModel : "other");
  const [customModel, setCustomModel] = useState(known ? "" : initialModel);
  const [modelError, setModelError] = useState<string | null>(null);
  const [tokenError, setTokenError] = useState<{ key: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!agent || gone) return null;
  const fields = SECRETS[platform];
  const secret = (key: string): SecretState => secrets[key] ?? { value: "", clear: false };
  const setSecret = (key: string, patch: Partial<SecretState>) => {
    setTokenError(null);
    setSecrets((s) => ({ ...s, [key]: { ...secret(key), ...patch } }));
  };
  const configured = editing && existing!.configured && existing!.platform === platform;

  const choosePlatform = (p: ConnectorPlatform) => {
    if (p === platform) return;
    setPlatform(p);
    setSecrets({});
    setTokenError(null);
    setUsers([]);
    setChannels([]);
  };
  /** Arrow keys move between the platform radios (one tab stop for the group). */
  const onPlatformKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = PLATFORMS[(PLATFORMS.indexOf(platform) + step + PLATFORMS.length) % PLATFORMS.length]!;
    choosePlatform(next);
    const buttons = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("[role=radio]");
    buttons?.[PLATFORMS.indexOf(next)]?.focus();
  };

  const submit = async () => {
    setError(null);
    if (idError(platform, "user", users) || idError(platform, "channel", channels)) {
      setError("Fix the highlighted IDs, or remove them, before saving.");
      return;
    }
    const model = modelChoice === "other" ? customModel.trim() : modelChoice;
    if (modelChoice === "other" && (model.length > 100 || !MODEL_PATTERN.test(model))) {
      setModelError("Enter a Claude model id like claude-sonnet-5-5: lowercase letters, numbers, dots and dashes after claude-.");
      return;
    }
    const out: Record<string, string> = {};
    for (const f of fields) {
      const s = secret(f.key);
      if (s.clear) out[f.key] = "";
      else if (s.value.trim()) out[f.key] = s.value.trim();
    }
    if (!editing) {
      const missing = fields.find((f) => !out[f.key]);
      if (missing) {
        setTokenError({ key: missing.key, message: `Paste the ${missing.label.toLowerCase()} to connect the bot.` });
        return;
      }
    }
    const config: ConnectorConfig = { allowedUserIds: users, allowedChannelIds: channels, requireMention };
    setBusy(true);
    try {
      let saved;
      if (existing) {
        saved = await api.updateConnector(agentId, existing.id, {
          ...(Object.keys(out).length ? { secrets: out } : {}),
          config: { ...config, model: model || null },
        });
      } else {
        const input: AgentConnectorInput = { platform, enabled: true, secrets: out, config: model ? { ...config, model } : config };
        saved = await api.createConnector(agentId, input);
      }
      upsertConnector(saved);
      toast(existing ? `Saved the ${PLATFORM_NAME[platform]} bot.` : `Connecting ${agent.name} to ${PLATFORM_NAME[platform]}.`, "success");
      closeDialog();
    } catch (err) {
      setBusy(false);
      // The server names the field ("secrets.token: ..."): show the message on that field.
      const message = errorMessage(err);
      const field = /^secrets\.(\w+): (.+)$/s.exec(message);
      if (field && fields.some((f) => f.key === field[1])) setTokenError({ key: field[1]!, message: field[2]! });
      else setError(message.replace(/^config\.\w+: /, ""));
      // Bring the problem into view: the dialog body may be scrolled away from it.
      requestAnimationFrame(() => document.querySelector(".dialog [aria-invalid=true], .dialog .notice-danger")?.scrollIntoView({ block: "center", behavior: "smooth" }));
    }
  };

  return (
    <Dialog
      title={editing ? `Edit ${PLATFORM_NAME[platform]} bot` : `Connect ${agent.name} to a chat app`}
      subtitle={
        editing ? undefined : `People talk to ${agent.name} through its own bot, with the same tools and personality. Tokens are stored encrypted and never shown again.`
      }
      onClose={closeDialog}
      onSubmit={submit}
      wide
      footer={
        <>
          <a className="btn btn-ghost dialog-foot-start" href={DOCS} target="_blank" rel="noreferrer">
            Setup guide
            <Icon name="external" size={16} />
          </a>
          <button type="button" className="btn btn-ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? <span className="spinner" /> : null}
            {editing ? "Save" : "Connect"}
          </button>
        </>
      }
    >
      <div className="dialog-section">
        {!editing ? (
          <div className="field">
            <span className="label" id="platform-label">
              App
            </span>
            <div className="segmented" role="radiogroup" aria-labelledby="platform-label">
              {PLATFORMS.map((p) => (
                <button
                  key={p}
                  type="button"
                  role="radio"
                  aria-checked={platform === p}
                  tabIndex={platform === p ? 0 : -1}
                  className="segment"
                  onClick={() => choosePlatform(p)}
                  onKeyDown={onPlatformKey}
                >
                  {PLATFORM_NAME[p]}
                </button>
              ))}
            </div>
            {taken.includes(platform) ? <p className="help">{agent.name} already has a {PLATFORM_NAME[platform]} bot. You can add another one.</p> : null}
          </div>
        ) : null}
        {fields.map((f) => {
          const s = secret(f.key);
          return (
            <Field key={`${platform}-${f.key}`} label={f.label} help={f.help} error={tokenError?.key === f.key ? tokenError.message : null}>
              {(p) => (
                <div className="input-with-action">
                  <input
                    {...p}
                    className="input"
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    value={s.value}
                    disabled={s.clear}
                    placeholder={s.clear ? "Removed when you save" : configured ? "Saved. Paste a new token to replace it" : f.placeholder}
                    onChange={(e) => setSecret(f.key, { value: e.target.value })}
                  />
                  {configured ? (
                    <button type="button" className="btn btn-ghost" onClick={() => setSecret(f.key, { clear: !s.clear, value: "" })}>
                      {s.clear ? "Undo" : "Clear"}
                    </button>
                  ) : null}
                </div>
              )}
            </Field>
          );
        })}
      </div>

      <div className="dialog-section">
        <p className="dialog-section-title">Who can talk to it</p>
        <p className="dialog-section-sub">
          Anyone who can message the bot can ask {agent.name} to use its tools. If it can run commands or use a browser, list only people you trust.
        </p>
        <IdField
          label="Allowed people"
          platform={platform}
          kind="user"
          value={users}
          onChange={setUsers}
          help="Leave empty to let anyone in the allowed channels talk to it."
          hint={ID_HELP[platform].user}
        />
        <IdField
          label="Allowed channels"
          platform={platform}
          kind="channel"
          value={channels}
          onChange={setChannels}
          help="Leave empty to answer in any channel the bot can see. Direct messages aren't affected."
          hint={ID_HELP[platform].channel}
        />
        <div style={{ marginTop: 8 }}>
          <ToggleRow
            icon="message"
            title="Answer only when mentioned in group channels"
            body="Direct messages are always answered. Turn off to answer every message in the allowed channels."
            checked={requireMention}
            onChange={setRequireMention}
          />
        </div>
      </div>

      <div className="dialog-section">
        <Field
          label="Model"
          help={
            modelChoice === ""
              ? `Uses ${agent.name}'s own model. A faster model can suit a busy public bot.`
              : modelChoice === "other"
                ? "Any Claude model id Claude Code accepts."
                : MODEL_CHOICES.find((m) => m.id === modelChoice)?.note
          }
        >
          {(p) => (
            <select
              {...p}
              className="select"
              value={modelChoice}
              onChange={(e) => {
                setModelChoice(e.target.value);
                setModelError(null);
              }}
            >
              <option value="">Agent's model (default)</option>
              {MODEL_CHOICES.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
              <option value="other">Other…</option>
            </select>
          )}
        </Field>
        {modelChoice === "other" ? (
          <Field label="Model id" error={modelError}>
            {(p) => (
              <input
                {...p}
                className="input"
                value={customModel}
                placeholder="claude-sonnet-5-5"
                spellCheck={false}
                autoComplete="off"
                aria-invalid={modelError ? true : undefined}
                onChange={(e) => {
                  setCustomModel(e.target.value);
                  setModelError(null);
                }}
              />
            )}
          </Field>
        ) : null}
      </div>

      {error ? (
        <div className="notice notice-danger" role="alert" style={{ marginTop: 16 }}>
          <Icon name="alert" size={18} />
          <span>{error}</span>
        </div>
      ) : null}
    </Dialog>
  );
}
