import { useEffect, useMemo, useState } from "react";
import type { Invite, Role, User } from "@openbot/shared";
import { api, errorMessage } from "../api/client";
import { Avatar } from "../components/Avatar";
import { Dialog } from "../components/Dialog";
import { Field } from "../components/Field";
import { Icon } from "../components/Icon";
import { ViewHeader } from "../components/ViewHeader";
import { formatShortDay } from "../lib/format";
import { openConversationWith, upsertUser } from "../state/actions";
import { openDialog, toast, useStore } from "../state/store";

const ROLE_LABEL: Record<Role, string> = { owner: "Owner", admin: "Admin", member: "Member" };

function InviteDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (i: Invite) => void }) {
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<Invite | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const inv = await api.createInvite({ email: email.trim() || undefined, role });
      setCreated(inv);
      onCreated(inv);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!created?.url) return;
    try {
      await navigator.clipboard.writeText(created.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast("Could not copy. Select the link and copy it manually.", "error");
    }
  };

  if (created) {
    return (
      <Dialog
        title="Invite link ready"
        subtitle="Send this link to the person you are inviting. It works once and is shown only now."
        onClose={onClose}
        footer={
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        }
      >
        <div className="invite-link">
          <input className="input" readOnly value={created.url ?? ""} onFocus={(e) => e.currentTarget.select()} aria-label="Invite link" />
          <button type="button" className="btn" onClick={copy} data-autofocus>
            <Icon name={copied ? "check" : "copy"} size={16} />
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
        <p className="help" style={{ marginTop: 8 }}>
          Expires {formatShortDay(created.expiresAt)}. {created.email ? `Only ${created.email} can use it.` : "Anyone with the link can join."}
        </p>
      </Dialog>
    );
  }

  return (
    <Dialog
      title="Invite someone"
      subtitle="Creates a sign-up link. OpenBot does not send email, so you share the link yourself."
      onClose={onClose}
      onSubmit={submit}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? <span className="spinner" /> : null}
            Create invite link
          </button>
        </>
      }
    >
      <Field label="Email" note="optional" help="If set, only this address can accept the invite.">
        {(p) => <input {...p} data-autofocus className="input" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" />}
      </Field>
      <Field label="Role" help="Admins can manage people, settings and every AI employee.">
        {(p) => (
          <select {...p} className="select" value={role} onChange={(e) => setRole(e.target.value as Role)}>
            <option value="member">Member</option>
            <option value="admin">Admin</option>
          </select>
        )}
      </Field>
      {error ? (
        <div className="notice notice-danger" role="alert" style={{ marginTop: 16 }}>
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}

export function PeopleView() {
  const users = useStore((s) => s.users);
  const me = useStore((s) => s.me);
  const isAdmin = me?.role === "owner" || me?.role === "admin";
  const [invites, setInvites] = useState<Invite[] | null>(null);
  const [inviting, setInviting] = useState(false);

  useEffect(() => {
    if (!isAdmin) return;
    api
      .invites()
      .then(setInvites)
      .catch((err) => toast(`Could not load invites: ${errorMessage(err)}`, "error"));
  }, [isAdmin]);

  const people = useMemo(() => Object.values(users).sort((a, b) => a.name.localeCompare(b.name)), [users]);
  const pending = (invites ?? []).filter((i) => !i.acceptedAt && new Date(i.expiresAt).getTime() > Date.now());

  const changeRole = async (u: User, role: Role) => {
    try {
      upsertUser(await api.updateUser(u.id, { role }));
    } catch (err) {
      toast(`Could not change the role: ${errorMessage(err)}`, "error");
    }
  };

  const setDisabled = (u: User, disabled: boolean) =>
    openDialog({
      kind: "confirm",
      title: disabled ? `Deactivate ${u.name}?` : `Reactivate ${u.name}?`,
      body: disabled
        ? "They are signed out everywhere and can no longer sign in. Their messages stay."
        : "They can sign in again with their existing password.",
      confirmLabel: disabled ? "Deactivate" : "Reactivate",
      danger: disabled,
      onConfirm: async () => {
        try {
          upsertUser(await api.updateUser(u.id, { disabled }));
        } catch (err) {
          toast(errorMessage(err), "error");
        }
      },
    });

  const revoke = (i: Invite) =>
    openDialog({
      kind: "confirm",
      title: "Revoke this invite?",
      body: "The link stops working right away.",
      confirmLabel: "Revoke invite",
      danger: true,
      onConfirm: async () => {
        try {
          await api.revokeInvite(i.id);
          setInvites((list) => list?.filter((x) => x.id !== i.id) ?? null);
        } catch (err) {
          toast(`Could not revoke the invite: ${errorMessage(err)}`, "error");
        }
      },
    });

  return (
    <div className="view">
      <ViewHeader
        title="People"
        actions={
          isAdmin ? (
            <button type="button" className="btn btn-sm btn-primary" onClick={() => setInviting(true)}>
              <Icon name="plus" size={16} />
              Invite
            </button>
          ) : null
        }
      />
      <div className="view-scroll">
        <div className="view-content">
          <section className="card">
            <div className="card-head">
              <h2 className="card-title">Members</h2>
              <span className="card-meta">{people.length}</span>
            </div>
            <ul className="table-list" role="list">
              {people.map((u) => (
                <li key={u.id} className={`person-row${u.disabled ? " is-disabled" : ""}`}>
                  <Avatar member={{ type: "user", id: u.id }} size={36} showStatus />
                  <div className="person-text">
                    <span className="person-name">
                      {u.name}
                      {u.id === me?.id ? <span className="member-you"> (you)</span> : null}
                    </span>
                    <span className="person-sub">
                      {[u.title, u.email].filter(Boolean).join(" · ")}
                      {u.disabled ? " · Deactivated" : ""}
                    </span>
                  </div>
                  {isAdmin && u.id !== me?.id && u.role !== "owner" ? (
                    <select
                      className="select select-sm"
                      value={u.role}
                      aria-label={`Role for ${u.name}`}
                      onChange={(e) => void changeRole(u, e.target.value as Role)}
                    >
                      <option value="member">Member</option>
                      <option value="admin">Admin</option>
                    </select>
                  ) : (
                    <span className="tag">{ROLE_LABEL[u.role]}</span>
                  )}
                  <div className="person-actions">
                    {u.id !== me?.id ? (
                      <button type="button" className="icon-btn icon-btn-sm" onClick={() => void openConversationWith([{ type: "user", id: u.id }])} aria-label={`Message ${u.name}`}>
                        <Icon name="message" size={16} />
                      </button>
                    ) : null}
                    {isAdmin && u.id !== me?.id && u.role !== "owner" ? (
                      <button
                        type="button"
                        className="icon-btn icon-btn-sm"
                        onClick={() => setDisabled(u, !u.disabled)}
                        aria-label={u.disabled ? `Reactivate ${u.name}` : `Deactivate ${u.name}`}
                        title={u.disabled ? "Reactivate" : "Deactivate"}
                      >
                        <Icon name={u.disabled ? "refresh" : "power"} size={16} />
                      </button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          </section>

          {isAdmin ? (
            <section className="card">
              <div className="card-head">
                <h2 className="card-title">Pending invites</h2>
                <span className="card-meta">{pending.length}</span>
              </div>
              {invites === null ? <p className="card-empty">Loading invites</p> : null}
              {invites && pending.length === 0 ? (
                <p className="card-empty">No pending invites. Create an invite link to add someone to the workspace.</p>
              ) : null}
              {pending.length ? (
                <ul className="table-list" role="list">
                  {pending.map((i) => (
                    <li key={i.id} className="person-row">
                      <span className="invite-icon">
                        <Icon name="user" size={18} />
                      </span>
                      <div className="person-text">
                        <span className="person-name">{i.email ?? "Anyone with the link"}</span>
                        <span className="person-sub">
                          {ROLE_LABEL[i.role]} · Created {formatShortDay(i.createdAt)} · Expires {formatShortDay(i.expiresAt)}
                        </span>
                      </div>
                      <button type="button" className="btn btn-sm btn-danger" onClick={() => revoke(i)}>
                        Revoke
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          ) : null}
        </div>
      </div>
      {inviting ? <InviteDialog onClose={() => setInviting(false)} onCreated={(i) => setInvites((l) => [i, ...(l ?? [])])} /> : null}
    </div>
  );
}
