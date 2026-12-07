import { memo, useEffect, useRef, useState } from "react";
import type { Approval, Message as Msg } from "@openbot/shared";
import { Avatar } from "../components/Avatar";
import { Icon } from "../components/Icon";
import { Markdown } from "../components/Markdown";
import { formatCost, formatDuration, formatFull, formatTime, plural } from "../lib/format";
import { useSmoothText } from "../lib/useSmoothText";
import { decideApproval, deleteMessage, editMessage, loadThread, stopReply } from "../state/actions";
import { openDialog, openPanel, setState, toast, useStore } from "../state/store";
import { WorkTrail } from "./WorkTrail";

const EMPTY: never[] = [];

function ApprovalCard({ approvalId, agentName, saved }: { approvalId: string; agentName: string; saved?: Approval }) {
  // The live store wins; the copy saved on the message covers approvals decided before this page loaded.
  const approval = (useStore((s) => s.approvals[approvalId]) as Approval | undefined) ?? saved;
  const decider = useStore((s) => (approval?.decidedBy ? s.users[approval.decidedBy]?.name : undefined));
  const [busy, setBusy] = useState<"allow" | "deny" | null>(null);
  const status = approval?.status ?? "pending";

  const decide = async (d: "allow" | "deny") => {
    setBusy(d);
    await decideApproval(approvalId, d);
    setBusy(null);
  };

  const input = approval?.input;
  const inputText =
    input === undefined || input === null
      ? null
      : typeof input === "string"
        ? input
        : (() => {
            const o = input as Record<string, unknown>;
            if (typeof o.command === "string") return o.command;
            if (typeof o.file_path === "string") return o.file_path;
            if (typeof o.url === "string") return o.url;
            return JSON.stringify(input, null, 2);
          })();

  return (
    <div className={`approval is-${status}`} role="group" aria-label="Approval request">
      <div className="approval-head">
        <Icon name="shield" size={18} className="approval-icon" />
        <div className="approval-text">
          <p className="approval-title">
            {status === "pending" ? `${agentName} needs your approval` : `${agentName} asked for approval`}
          </p>
          <p className="approval-summary">{approval?.summary ?? "This action needs a person to allow it before the agent continues."}</p>
        </div>
      </div>
      {inputText ? (
        <pre className="approval-input">
          <code>{inputText.length > 600 ? `${inputText.slice(0, 600)}…` : inputText}</code>
        </pre>
      ) : null}
      {status === "pending" ? (
        <div className="approval-actions">
          <button type="button" className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => decide("allow")}>
            {busy === "allow" ? <span className="spinner" /> : null}
            Allow
          </button>
          <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => decide("deny")}>
            {busy === "deny" ? <span className="spinner" /> : null}
            Deny
          </button>
          {approval?.tool ? <span className="approval-tool">{approval.tool}</span> : null}
        </div>
      ) : (
        <p className="approval-result">
          <Icon name={status === "allowed" ? "check" : "x"} size={16} />
          {status === "allowed" ? "Allowed" : status === "denied" ? "Denied" : "Expired without a decision"}
          {decider && status !== "expired" ? ` by ${decider}` : ""}
        </p>
      )}
    </div>
  );
}

function InlineEditor({ message }: { message: Msg }) {
  const [text, setText] = useState(message.text);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`;
  }, [text]);
  const cancel = () => setState({ editingId: null });
  const save = async () => {
    const t = text.trim();
    if (!t || t === message.text) return cancel();
    if (await editMessage(message.id, t)) cancel();
  };
  return (
    <div className="inline-edit">
      <textarea
        ref={ref}
        className="textarea inline-edit-input"
        value={text}
        aria-label="Edit message"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            cancel();
          } else if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void save();
          }
        }}
      />
      <div className="inline-edit-actions">
        <span className="help">Enter to save, Esc to cancel</span>
        <button type="button" className="btn btn-sm btn-ghost" onClick={cancel}>
          Cancel
        </button>
        <button type="button" className="btn btn-sm btn-primary" onClick={() => void save()}>
          Save
        </button>
      </div>
    </div>
  );
}

function ThreadSummary({ message }: { message: Msg }) {
  const count = message.replyCount ?? 0;
  if (count === 0) return null;
  return (
    <button
      type="button"
      className="thread-summary"
      onClick={() => {
        openPanel({ kind: "thread", rootId: message.id, channelId: message.channelId });
        void loadThread(message.channelId, message.id);
      }}
    >
      <Icon name="thread" size={16} />
      <span className="thread-summary-count">{plural(count, "reply", "replies")}</span>
      {message.lastReplyAt ? <span className="thread-summary-time">Last reply {formatTime(message.lastReplyAt)}</span> : null}
    </button>
  );
}

export const MessageRow = memo(function MessageRow({
  id,
  continued,
  inThread,
  isRoot,
}: {
  id: string;
  continued: boolean;
  inThread?: boolean;
  isRoot?: boolean;
}) {
  const m = useStore((s) => s.messages[id]);
  const meId = useStore((s) => s.me?.id);
  const agent = useStore((s) => (m?.author.type === "agent" ? s.agents[m.author.id] : undefined));
  const user = useStore((s) => (m?.author.type === "user" ? s.users[m.author.id] : undefined));
  const author = !m
    ? null
    : m.author.type === "agent"
      ? { name: agent?.name ?? "Removed AI employee", title: agent?.title ?? "", kind: "agent" as const }
      : m.author.type === "system"
        ? { name: "OpenBot", title: "", kind: "system" as const }
        : { name: user?.name ?? "Unknown person", title: "", kind: "user" as const };
  const liveActivity = useStore((s) => s.activity[id]);
  const editing = useStore((s) => s.editingId === id);
  const streaming = m?.status === "streaming";
  const shownText = useSmoothText(m?.text ?? "", streaming);

  if (!m || !author) return null;

  if (m.author.type === "system") {
    return (
      <div className="msg-system" role="listitem">
        <span>{m.text}</span>
        <time dateTime={m.createdAt} title={formatFull(m.createdAt)}>
          {formatTime(m.createdAt)}
        </time>
      </div>
    );
  }

  const isAgent = m.author.type === "agent";
  const mine = m.author.type === "user" && m.author.id === meId;
  const steps = liveActivity ?? m.metadata.activity ?? EMPTY;
  const showTrail = isAgent && (streaming || steps.length > 0);
  const meta = m.metadata;
  const costLine =
    isAgent && !streaming && (meta.costUsd !== undefined || meta.durationMs !== undefined)
      ? [meta.costUsd !== undefined ? formatCost(meta.costUsd) : null, meta.durationMs !== undefined ? formatDuration(meta.durationMs) : null]
          .filter(Boolean)
          .join(" · ")
      : null;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(m.text);
      toast("Message copied.", "success");
    } catch {
      toast("Could not copy. Your browser blocked clipboard access.", "error");
    }
  };

  const confirmDelete = () =>
    openDialog({
      kind: "confirm",
      title: "Delete this message?",
      body: "It will be removed for everyone in the conversation. This cannot be undone.",
      confirmLabel: "Delete message",
      danger: true,
      onConfirm: () => deleteMessage(m.id),
    });

  return (
    <div
      className={`msg${continued ? " is-continued" : ""}${streaming ? " is-streaming" : ""}${m.status === "error" ? " is-error" : ""}${editing ? " is-editing" : ""}`}
      role="listitem"
      data-id={m.id}
      aria-busy={streaming || undefined}
    >
      <div className="msg-gutter">
        {continued ? (
          <time className="msg-gutter-time" dateTime={m.createdAt} title={formatFull(m.createdAt)}>
            {formatTime(m.createdAt).replace(/\s?[AP]M$/i, "")}
          </time>
        ) : (
          <Avatar member={{ type: m.author.type as "user" | "agent", id: m.author.id }} size={36} working={streaming} />
        )}
      </div>
      <div className="msg-body">
        {!continued ? (
          <div className="msg-head">
            <span className="msg-author">{author.name}</span>
            {author.kind === "agent" && author.title ? <span className="msg-role">{author.title}</span> : null}
            <time className="msg-time" dateTime={m.createdAt} title={formatFull(m.createdAt)}>
              {formatTime(m.createdAt)}
            </time>
            {costLine ? <span className="msg-cost">{costLine}</span> : null}
          </div>
        ) : null}

        {showTrail ? (
          <WorkTrail steps={steps} working={streaming} startedAt={m.createdAt} durationMs={meta.durationMs} stopped={m.status === "stopped"} onStop={() => void stopReply(m.id)} />
        ) : null}

        {editing ? (
          <InlineEditor message={m} />
        ) : m.deleted ? (
          <p className="msg-deleted">This message was deleted.</p>
        ) : shownText ? (
          <div className="msg-text" aria-live={streaming ? "polite" : undefined}>
            <Markdown text={shownText} />
            {streaming ? <span className="caret" aria-hidden="true" /> : null}
            {m.editedAt ? (
              <span className="msg-edited" title={`Edited ${formatFull(m.editedAt)}`}>
                (edited)
              </span>
            ) : null}
          </div>
        ) : null}

        {m.status === "error" ? (
          <p className="msg-error">
            <Icon name="alert" size={16} />
            {meta.error || "The agent stopped because of an error."}
          </p>
        ) : null}
        {m.status === "stopped" && !showTrail ? <p className="msg-note">Stopped before finishing.</p> : null}

        {meta.approvalId ? <ApprovalCard approvalId={meta.approvalId} agentName={author.name} saved={meta.approval} /> : null}

        {!inThread ? <ThreadSummary message={m} /> : null}
      </div>

      {!editing && !m.deleted ? (
        <div className="msg-actions" role="toolbar" aria-label="Message actions">
          {streaming && isAgent ? (
            <button type="button" className="msg-action" onClick={() => void stopReply(m.id)} aria-label="Stop reply" title="Stop reply">
              <Icon name="stop" size={16} />
            </button>
          ) : null}
          {!inThread && !isRoot ? (
            <button
              type="button"
              className="msg-action"
              aria-label="Reply in thread"
              title="Reply in thread"
              onClick={() => {
                openPanel({ kind: "thread", rootId: m.id, channelId: m.channelId });
                void loadThread(m.channelId, m.id);
              }}
            >
              <Icon name="thread" size={16} />
            </button>
          ) : null}
          <button type="button" className="msg-action" onClick={copy} aria-label="Copy text" title="Copy text">
            <Icon name="copy" size={16} />
          </button>
          {mine ? (
            <>
              <button type="button" className="msg-action" onClick={() => setState({ editingId: m.id })} aria-label="Edit message" title="Edit">
                <Icon name="edit" size={16} />
              </button>
              <button type="button" className="msg-action msg-action-danger" onClick={confirmDelete} aria-label="Delete message" title="Delete">
                <Icon name="trash" size={16} />
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
