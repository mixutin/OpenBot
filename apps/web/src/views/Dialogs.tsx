import { useEffect, useState } from "react";
import type { Channel, MemberRef } from "@openbot/shared";
import { api, errorMessage } from "../api/client";
import { Dialog } from "../components/Dialog";
import { Choice, Field } from "../components/Field";
import { Icon } from "../components/Icon";
import { MemberPicker } from "../components/MemberPicker";
import { plural } from "../lib/format";
import { channelPath, navigate } from "../lib/router";
import { loadHistory, openConversationWith, upsertChannel } from "../state/actions";
import { closeDialog, toast, useStore, type Dialog as DialogState } from "../state/store";
import { AgentDialog } from "./AgentDialog";
import { CallDialog } from "./CallDialog";
import { ConnectorDialog } from "./ConnectorDialog";
import { McpDialog } from "./McpDialog";
import { ProfileDialog } from "./ProfileDialog";
import { QuickSwitcher } from "./QuickSwitcher";

function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

function CreateChannelDialog() {
  const [name, setName] = useState("");
  const [topic, setTopic] = useState("");
  const [isPrivate, setIsPrivate] = useState<"public" | "private">("public");
  const [members, setMembers] = useState<MemberRef[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    const n = slug(name);
    if (!n) return setError("Enter a channel name.");
    setBusy(true);
    setError(null);
    try {
      const c = await api.createChannel({ kind: "channel", name: n, topic: topic.trim(), isPrivate: isPrivate === "private", members });
      upsertChannel(c);
      closeDialog();
      navigate(channelPath(c.id));
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title="Create a channel"
      subtitle="Channels are where your team and AI employees work on a topic together."
      onClose={closeDialog}
      onSubmit={submit}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? <span className="spinner" /> : null}
            Create channel
          </button>
        </>
      }
    >
      <Field label="Name" help={name && slug(name) !== name ? `Will be created as #${slug(name)}` : "Lowercase, without spaces. For example: launch-plan"}>
        {(p) => (
          <div className="input-prefix">
            <Icon name="hash" size={16} />
            <input {...p} data-autofocus className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} placeholder="launch-plan" />
          </div>
        )}
      </Field>
      <Field label="Topic" note="optional">
        {(p) => <input {...p} className="input" value={topic} onChange={(e) => setTopic(e.target.value)} maxLength={250} placeholder="What this channel is for" />}
      </Field>
      <div className="field">
        <span className="label">Access</span>
        <Choice
          label="Access"
          value={isPrivate}
          onChange={setIsPrivate}
          options={[
            { value: "public", title: "Public", body: "Anyone in the workspace can find and join it." },
            { value: "private", title: "Private", body: "Only people and AI employees you add can see it." },
          ]}
        />
      </div>
      <div className="field">
        <span className="label">Add members</span>
        <MemberPicker selected={members} onChange={setMembers} autoFocus={false} />
      </div>
      {error ? (
        <div className="notice notice-danger" role="alert" style={{ marginTop: 16 }}>
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}

function NewMessageDialog() {
  const [members, setMembers] = useState<MemberRef[]>([]);
  const [busy, setBusy] = useState(false);
  const agentsCount = members.filter((m) => m.type === "agent").length;

  const submit = async () => {
    if (!members.length) return;
    setBusy(true);
    closeDialog();
    await openConversationWith(members);
  };

  return (
    <Dialog
      title="New message"
      subtitle="Message one person or AI employee, or start a group with any mix of both."
      onClose={closeDialog}
      onSubmit={submit}
      footer={
        <>
          <span className="help dialog-foot-start">
            {members.length === 0
              ? "Pick at least one"
              : members.length === 1
                ? "Direct message"
                : `Group of ${members.length + 1}${agentsCount ? `, ${plural(agentsCount, "AI employee")}` : ""}`}
          </span>
          <button type="button" className="btn btn-ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={!members.length || busy}>
            {members.length > 1 ? "Start group" : "Open conversation"}
          </button>
        </>
      }
    >
      <MemberPicker selected={members} onChange={setMembers} />
    </Dialog>
  );
}

function BrowseDialog() {
  const [list, setList] = useState<Channel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mine = useStore((s) => s.channels);

  useEffect(() => {
    api
      .browseChannels()
      .then(setList)
      .catch((err) => setError(errorMessage(err)));
  }, []);

  const open = async (c: Channel) => {
    if (!mine[c.id]) {
      try {
        upsertChannel(await api.joinChannel(c.id));
      } catch (err) {
        toast(`Could not join #${c.name}: ${errorMessage(err)}`, "error");
        return;
      }
    }
    closeDialog();
    navigate(channelPath(c.id));
    void loadHistory(c.id, { fresh: true });
  };

  return (
    <Dialog title="Browse channels" subtitle="Public channels in this workspace." onClose={closeDialog}>
      {error ? <p className="field-error">{error}</p> : null}
      {!list && !error ? <p className="help">Loading channels</p> : null}
      {list && list.length === 0 ? <p className="help">No public channels yet.</p> : null}
      {list && list.length > 0 ? (
        <ul className="browse-list" role="list">
          {list.map((c) => (
            <li key={c.id}>
              <button type="button" className="browse-item" onClick={() => void open(c)}>
                <Icon name="hash" size={16} />
                <span className="browse-text">
                  <span className="browse-name">{c.name}</span>
                  <span className="browse-sub">
                    {plural(c.members.length, "member")}
                    {c.topic ? `, ${c.topic}` : ""}
                  </span>
                </span>
                <span className={`tag${mine[c.id] ? "" : " tag-brass"}`}>{mine[c.id] ? "Joined" : "Join"}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </Dialog>
  );
}

function AddMembersDialog({ channelId }: { channelId: string }) {
  const channel = useStore((s) => s.channels[channelId]);
  const [members, setMembers] = useState<MemberRef[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async () => {
    if (!members.length) return;
    setBusy(true);
    try {
      await api.addMembers(channelId, members);
      closeDialog();
      toast(`Added ${plural(members.length, "member")}.`, "success");
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={channel?.kind === "channel" ? `Add to #${channel.name}` : "Add to this group"}
      onClose={closeDialog}
      onSubmit={submit}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={!members.length || busy}>
            Add
          </button>
        </>
      }
    >
      <MemberPicker selected={members} onChange={setMembers} exclude={channel?.members ?? []} />
      {error ? (
        <div className="notice notice-danger" role="alert" style={{ marginTop: 16 }}>
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}

function EditChannelDialog({ channelId }: { channelId: string }) {
  const channel = useStore((s) => s.channels[channelId]);
  const [name, setName] = useState(channel?.name ?? "");
  const [topic, setTopic] = useState(channel?.topic ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!channel) return null;
  const isChannel = channel.kind === "channel";
  const submit = async () => {
    setBusy(true);
    try {
      const c = await api.updateChannel(channel.id, { name: isChannel ? slug(name) : name.trim() || undefined, topic: topic.trim() });
      upsertChannel(c);
      closeDialog();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={isChannel ? "Edit channel" : "Name this group"}
      onClose={closeDialog}
      onSubmit={submit}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Save
          </button>
        </>
      }
    >
      <Field label="Name">{(p) => <input {...p} data-autofocus className="input" value={name} onChange={(e) => setName(e.target.value)} />}</Field>
      <Field label="Topic" note="optional">
        {(p) => <input {...p} className="input" value={topic} onChange={(e) => setTopic(e.target.value)} />}
      </Field>
      {error ? (
        <div className="notice notice-danger" role="alert" style={{ marginTop: 16 }}>
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}

function ConfirmDialog({ d }: { d: Extract<DialogState, { kind: "confirm" }> }) {
  const [busy, setBusy] = useState(false);
  return (
    <Dialog
      title={d.title}
      onClose={closeDialog}
      onSubmit={async () => {
        setBusy(true);
        await d.onConfirm();
        closeDialog();
      }}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" data-autofocus className={`btn ${d.danger ? "btn-danger-solid" : "btn-primary"}`} disabled={busy}>
            {busy ? <span className="spinner" /> : null}
            {d.confirmLabel}
          </button>
        </>
      }
    >
      <p className="confirm-body">{d.body}</p>
    </Dialog>
  );
}

export function Dialogs() {
  const d = useStore((s) => s.dialog);
  if (!d) return null;
  switch (d.kind) {
    case "switcher":
      return <QuickSwitcher />;
    case "channel":
      return <CreateChannelDialog />;
    case "message":
      return <NewMessageDialog />;
    case "browse":
      return <BrowseDialog />;
    case "agent":
      return <AgentDialog agentId={d.agentId} />;
    case "mcp":
      return <McpDialog agentId={d.agentId} mcpId={d.mcpId} />;
    case "connector":
      return <ConnectorDialog agentId={d.agentId} connectorId={d.connectorId} />;
    case "call":
      return <CallDialog agentId={d.agentId} />;
    case "profile":
      return <ProfileDialog />;
    case "addMembers":
      return <AddMembersDialog channelId={d.channelId} />;
    case "editChannel":
      return <EditChannelDialog channelId={d.channelId} />;
    case "confirm":
      return <ConfirmDialog d={d} />;
  }
}
