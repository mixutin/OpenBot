import { useState } from "react";
import { api, errorMessage } from "../api/client";
import { Avatar } from "../components/Avatar";
import { Dialog } from "../components/Dialog";
import { Field } from "../components/Field";
import { Icon } from "../components/Icon";
import { getThemePref, setThemePref, type ThemePref } from "../lib/theme";
import { upsertUser } from "../state/actions";
import { closeDialog, toast, useStore } from "../state/store";

const E164 = /^\+[1-9]\d{6,14}$/;

export function ProfileDialog() {
  const me = useStore((s) => s.me);
  const phoneReady = useStore((s) => s.boot?.features.phone ?? false);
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
