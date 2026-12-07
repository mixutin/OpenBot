import { useEffect, useState, type KeyboardEvent } from "react";
import type { SudoStatus } from "@openbot/shared";
import { api, errorMessage } from "../api/client";
import { Avatar } from "../components/Avatar";
import { Dialog } from "../components/Dialog";
import { Choice, Field } from "../components/Field";
import { Icon } from "../components/Icon";
import { formatSince } from "../lib/format";
import { getThemePref, setThemePref, type ThemePref } from "../lib/theme";
import { upsertUser } from "../state/actions";
import { closeDialog, openDialog, toast, useStore } from "../state/store";

const E164 = /^\+[1-9]\d{6,14}$/;

/** Individual mode: the sudo password full-access agents may use. Never shown back. */
function SudoSection() {
  const [status, setStatus] = useState<SudoStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [policy, setPolicy] = useState<SudoStatus["policy"]>("ask");
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .sudo()
      .then((s) => {
        setStatus(s);
        setPolicy(s.policy);
      })
      .catch((err) => setLoadError(errorMessage(err)));
  }, []);

  if (loadError) {
    return (
      <div className="dialog-section">
        <p className="dialog-section-title">Sudo password</p>
        <p className="field-error">{loadError}</p>
      </div>
    );
  }
  if (!status) {
    return (
      <div className="dialog-section">
        <p className="dialog-section-title">Sudo password</p>
        <p className="help">Loading</p>
      </div>
    );
  }

  const changed = !!password || (status.set && policy !== status.policy);

  const save = async () => {
    setError(null);
    if (!status.set && !password) return setError("Enter your sudo password.");
    setBusy("save");
    try {
      const s = await api.setSudo({ ...(password ? { password } : {}), policy });
      setStatus(s);
      setPolicy(s.policy);
      setPassword("");
      toast(password ? "Sudo password saved." : "Sudo setting saved.", "success");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = () =>
    openDialog({
      kind: "confirm",
      title: "Remove your sudo password?",
      body: "AI employees with sudo can't run administrator commands until you save it again.",
      confirmLabel: "Remove password",
      danger: true,
      onConfirm: async () => {
        try {
          await api.removeSudo();
          toast("Sudo password removed.", "success");
        } catch (err) {
          toast(`Could not remove the sudo password: ${errorMessage(err)}`, "error");
        }
        // The profile dialog was replaced by the confirmation; reopen it.
        openDialog({ kind: "profile" });
      },
    });

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      if (changed) void save();
    }
  };

  return (
    <div className="dialog-section">
      <div className="sudo-head">
        <p className="dialog-section-title">Sudo password</p>
        {status.set ? (
          <span className="secret-state">
            <Icon name="check" size={16} />
            Saved{status.updatedAt ? `, updated ${formatSince(status.updatedAt)}` : ""}
          </span>
        ) : (
          <span className="tag">Not set</span>
        )}
      </div>
      <p className="dialog-section-sub">
        Stored encrypted on this computer and only released to AI employees you gave full access and sudo, for their runs you started.
      </p>
      <Field label={status.set ? "Replace password" : "Password"}>
        {(p) => (
          <input
            {...p}
            className="input"
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={password}
            placeholder={status.set ? "Saved. Type a new one to replace it" : "Your password for sudo"}
            onChange={(e) => {
              setPassword(e.target.value);
              setError(null);
            }}
            onKeyDown={onKey}
          />
        )}
      </Field>
      <div className="field" style={{ marginTop: 16 }}>
        <span className="label" id="sudo-policy">
          When an AI employee needs sudo
        </span>
        <Choice
          label="When an AI employee needs sudo"
          value={policy}
          onChange={setPolicy}
          options={[
            { value: "ask", title: "Ask me every time", body: "Each command waits until you allow it in the chat." },
            { value: "auto", title: "Use it without asking", body: "Runs right away. Every use still shows in the work trail." },
          ]}
        />
      </div>
      {error ? (
        <p className="field-error" role="alert" style={{ marginTop: 8 }}>
          {error}
        </p>
      ) : null}
      <div className="sudo-actions">
        {status.set ? (
          <button type="button" className="btn btn-sm btn-ghost" disabled={!!busy} onClick={remove}>
            Remove password
          </button>
        ) : null}
        <button type="button" className="btn btn-sm" disabled={!!busy || !changed} onClick={() => void save()}>
          {busy === "save" ? <span className="spinner" /> : null}
          {password ? (status.set ? "Replace password" : "Save password") : "Save setting"}
        </button>
      </div>
    </div>
  );
}

export function ProfileDialog() {
  const me = useStore((s) => s.me);
  const phoneReady = useStore((s) => s.boot?.features.phone ?? false);
  const individual = useStore((s) => s.boot?.mode === "individual");
  const [name, setName] = useState(me?.name ?? "");
  const [title, setTitle] = useState(me?.title ?? "");
  const [phone, setPhone] = useState(me?.phone ?? "");
  const [theme, setTheme] = useState<ThemePref>(getThemePref());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [phoneError, setPhoneError] = useState<string | null>(null);
  if (!me) return null;

  const submit = async () => {
    const p = phone.replace(/[\s()-]/g, "");
    if (p && !E164.test(p)) {
      setPhoneError("Use the international format: a plus sign, the country code and the number, for example +358401234567.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const u = await api.updateMe({ name: name.trim(), title: title.trim(), phone: p });
      if (u && typeof u === "object" && "id" in u) upsertUser(u);
      toast("Profile saved.", "success");
      closeDialog();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const chooseTheme = (t: ThemePref) => {
    setTheme(t);
    setThemePref(t);
  };

  return (
    <Dialog
      title="Your profile"
      onClose={closeDialog}
      onSubmit={submit}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? <span className="spinner" /> : null}
            Save profile
          </button>
        </>
      }
    >
      <div className="dialog-section">
        <div className="profile-head">
          <Avatar member={{ type: "user", id: me.id }} size={48} />
          <div>
            <p className="profile-name">{me.name}</p>
            <p className="help">
              {me.email} · @{me.handle} · {me.role === "owner" ? "Owner" : me.role === "admin" ? "Admin" : "Member"}
            </p>
          </div>
        </div>
        <div className="field-row" style={{ marginTop: 16 }}>
          <Field label="Name">{(p) => <input {...p} className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />}</Field>
          <Field label="Title" note="optional">
            {(p) => <input {...p} className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Product lead" />}
          </Field>
        </div>
        <Field
          label="Phone number"
          note="optional"
          error={phoneError}
          help={
            phoneError
              ? undefined
              : phoneReady
                ? "International format, for example +358401234567. AI employees with phone access can call you on this number, for example when a task needs your decision."
                : "International format, for example +358401234567. Once an admin sets up phone calls, AI employees with phone access can call you on this number."
          }
        >
          {(p) => (
            <input
              {...p}
              className="input"
              type="tel"
              inputMode="tel"
              autoComplete="tel"
              value={phone}
              placeholder="+358401234567"
              onChange={(e) => {
                setPhone(e.target.value);
                setPhoneError(null);
              }}
            />
          )}
        </Field>
      </div>
      {individual ? <SudoSection /> : null}
      <div className="dialog-section">
        <p className="dialog-section-title">Theme</p>
        <p className="dialog-section-sub">Saved on this device.</p>
        <div className="segmented segmented-icons" role="radiogroup" aria-label="Theme">
          {(
            [
              ["system", "Match system", "monitor"],
              ["dark", "Dark", "moon"],
              ["light", "Light", "sun"],
            ] as const
          ).map(([v, l, icon]) => (
            <button key={v} type="button" role="radio" aria-checked={theme === v} className="segment" onClick={() => chooseTheme(v)}>
              <Icon name={icon} size={16} />
              {l}
            </button>
          ))}
        </div>
      </div>
      {error ? (
        <div className="notice notice-danger" role="alert" style={{ marginTop: 16 }}>
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}
