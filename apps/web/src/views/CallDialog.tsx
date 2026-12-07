import { useMemo, useState } from "react";
import type { PhoneCall } from "@openbot/shared";
import { api, errorMessage } from "../api/client";
import { Avatar } from "../components/Avatar";
import { Dialog } from "../components/Dialog";
import { Field } from "../components/Field";
import { Icon } from "../components/Icon";
import { formatWhen } from "../lib/format";
import { parseRoute } from "../lib/router";
import { upsertCalls } from "../state/actions";
import { closeDialog, getState, openDialog, useStore } from "../state/store";

export const CALL_STATUS: Record<PhoneCall["status"], { label: string; tone: "" | "success" | "brass" | "danger" }> = {
  queued: { label: "Dialing", tone: "brass" },
  ringing: { label: "Ringing", tone: "brass" },
  "in-progress": { label: "On the call", tone: "success" },
  completed: { label: "Ended", tone: "" },
  failed: { label: "Failed", tone: "danger" },
  "no-answer": { label: "No answer", tone: "danger" },
  busy: { label: "Line busy", tone: "danger" },
};

export const callLive = (c: PhoneCall) => c.status === "queued" || c.status === "ringing" || c.status === "in-progress";

function CallStatus({ call }: { call: PhoneCall }) {
  const agent = useStore((s) => s.agents[call.agentId]);
  const person = useStore((s) => (call.userId ? s.users[call.userId] : undefined));
  const st = CALL_STATUS[call.status];
  const live = callLive(call);
  const lines = call.transcript.slice(-4);
  return (
    <div className="call-status" role="status" aria-live="polite">
      <div className="call-status-head">
        {person ? <Avatar member={{ type: "user", id: person.id }} size={40} /> : null}
        <div className="call-status-text">
          <p className="call-status-title">
            {live ? `${agent?.name ?? "The agent"} is calling ${person?.name ?? call.number}` : `Call to ${person?.name ?? call.number}`}
          </p>
          <p className="help">
            {call.number} · {formatWhen(call.startedAt)}
          </p>
        </div>
        <span className={`tag${st.tone ? ` tag-${st.tone}` : ""}`}>
          {live ? <span className="call-pulse" aria-hidden="true" /> : null}
          {st.label}
        </span>
      </div>
      <p className="call-reason">{call.reason}</p>
      {lines.length ? (
        <ol className="call-transcript" role="list">
          {lines.map((l, i) => (
            <li key={i}>
              <span className="call-speaker">{l.speaker === "agent" ? (agent?.name ?? "Agent") : (person?.name.split(" ")[0] ?? "Them")}</span>
              {l.text}
            </li>
          ))}
        </ol>
      ) : null}
      {call.status === "completed" ? <p className="help">The transcript is saved with the call. If you started it from a conversation, a summary is posted there.</p> : null}
    </div>
  );
}

export function CallDialog({ agentId }: { agentId: string }) {
  const agent = useStore((s) => s.agents[agentId]);
  const me = useStore((s) => s.me);
  const users = useStore((s) => s.users);
  const calls = useStore((s) => s.calls);
  const isAdmin = me?.role === "owner" || me?.role === "admin";
  const candidates = useMemo(
    () =>
      Object.values(users)
        .filter((u) => !u.disabled && (isAdmin || u.id === me?.id))
        .sort((a, b) => (a.id === me?.id ? -1 : b.id === me?.id ? 1 : a.name.localeCompare(b.name))),
    [users, isAdmin, me?.id],
  );
  const reachable = candidates.filter((u) => u.phone);
  const [picked, setPicked] = useState(reachable[0]?.id ?? "");
  // Members may load after the dialog opens; fall back to the first person who can be called.
  const userId = reachable.some((u) => u.id === picked) ? picked : (reachable[0]?.id ?? "");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [callId, setCallId] = useState<string | null>(null);
  const call = callId ? calls[callId] : undefined;

  if (!agent) return null;

  const submit = async () => {
    if (call) return closeDialog();
    setError(null);
    if (!userId) return setError("Choose who to call.");
    if (!reason.trim()) return setError(`Say why ${agent.name} is calling. It opens the call with this.`);
    setBusy(true);
    try {
      const route = parseRoute(getState().path);
      const c = await api.placeCall(agent.id, {
        userId,
        reason: reason.trim(),
        ...(route.name === "channel" ? { channelId: route.channelId } : {}),
      });
      upsertCalls([c]);
      setCallId(c.id);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const noOne = reachable.length === 0;

  return (
    <Dialog
      title={call ? "Phone call" : `Have ${agent.name} call someone`}
      subtitle={call ? undefined : `${agent.name} phones them from the workspace number, says it's an AI assistant and why it's calling, then talks it through.`}
      onClose={closeDialog}
      onSubmit={submit}
      footer={
        call ? (
          <button type="submit" className="btn btn-primary">
            {callLive(call) ? "Close" : "Done"}
          </button>
        ) : (
          <>
            <button type="button" className="btn btn-ghost" onClick={closeDialog}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={busy || noOne}>
              {busy ? <span className="spinner" /> : <Icon name="phone" size={16} />}
              Call now
            </button>
          </>
        )
      }
    >
      {call ? (
        <CallStatus call={call} />
      ) : noOne ? (
        <div className="notice">
          <Icon name="info" size={18} />
          <span>
            {isAdmin
              ? "Nobody has added a phone number yet. Members add theirs in their profile."
              : `You can have ${agent.name} call you once you add your phone number to your profile.`}{" "}
            {!me?.phone ? (
              <button type="button" className="link-btn" onClick={() => openDialog({ kind: "profile" })}>
                Add your number
              </button>
            ) : null}
          </span>
        </div>
      ) : (
        <>
          <Field label="Who to call" help={isAdmin ? "Only people who added a phone number to their profile can be called." : "You can have your own AI employees call you. Admins can call anyone."}>
            {(p) => (
              <select {...p} data-autofocus className="select" value={userId} onChange={(e) => setPicked(e.target.value)}>
                {candidates.map((u) => (
                  <option key={u.id} value={u.id} disabled={!u.phone}>
                    {u.id === me?.id ? `${u.name} (you)` : u.name}
                    {u.phone ? ` · ${u.phone}` : " · no phone number"}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Reason" help="Said at the start of the call. Keep it to a sentence or two.">
            {(p) => (
              <textarea
                {...p}
                className="textarea"
                rows={3}
                style={{ minHeight: 76 }}
                maxLength={500}
                value={reason}
                placeholder="The staging migration is ready and needs your go-ahead."
                onChange={(e) => setReason(e.target.value)}
              />
            )}
          </Field>
        </>
      )}
      {error ? (
        <div className="notice notice-danger" role="alert" style={{ marginTop: 16 }}>
          <Icon name="alert" size={18} />
          <span>{error}</span>
        </div>
      ) : null}
    </Dialog>
  );
}
