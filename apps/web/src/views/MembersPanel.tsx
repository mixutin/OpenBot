import { useMemo } from "react";
import type { ChannelMember } from "@openbot/shared";
import { Avatar } from "../components/Avatar";
import { Icon } from "../components/Icon";
import { PanelHeader } from "../components/PanelHeader";
import { api, errorMessage } from "../api/client";
import { openConversationWith } from "../state/actions";
import { openDialog, openPanel, toast, useStore } from "../state/store";

export function MembersPanel({ channelId }: { channelId: string }) {
  const channel = useStore((s) => s.channels[channelId]);
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const me = useStore((s) => s.me);
  const isAdmin = me?.role === "owner" || me?.role === "admin";

  const { people, bots } = useMemo(() => {
    const people: ChannelMember[] = [];
    const bots: ChannelMember[] = [];
    for (const m of channel?.members ?? []) (m.type === "agent" ? bots : people).push(m);
    const name = (m: ChannelMember) => (m.type === "agent" ? agents[m.id]?.name : users[m.id]?.name) ?? "";
    people.sort((a, b) => name(a).localeCompare(name(b)));
    bots.sort((a, b) => name(a).localeCompare(name(b)));
    return { people, bots };
  }, [channel, users, agents]);

  if (!channel) return null;
  const canManage = channel.kind !== "dm" && (isAdmin || channel.createdBy === me?.id || channel.kind === "group");

  const remove = (m: ChannelMember) => {
    const name = m.type === "agent" ? agents[m.id]?.name : users[m.id]?.name;
    openDialog({
      kind: "confirm",
      title: `Remove ${name ?? "this member"}?`,
      body: "They will no longer see new messages here.",
      confirmLabel: "Remove",
      danger: true,
      onConfirm: async () => {
        try {
          await api.removeMember(channel.id, m);
        } catch (err) {
          toast(`Could not remove the member: ${errorMessage(err)}`, "error");
        }
      },
    });
  };

  const row = (m: ChannelMember) => {
    const isAgent = m.type === "agent";
    const a = isAgent ? agents[m.id] : undefined;
    const u = !isAgent ? users[m.id] : undefined;
    const name = a?.name ?? u?.name ?? "Unknown";
    const sub = a ? a.title || "AI employee" : u?.title || (u?.role === "owner" ? "Owner" : "");
    return (
      <li key={`${m.type}:${m.id}`} className="member-row">
        <button
          type="button"
          className="member-main"
          onClick={() => (isAgent ? openPanel({ kind: "agent", agentId: m.id }) : m.id !== me?.id && void openConversationWith([{ type: "user", id: m.id }]))}
        >
          <Avatar member={m} size={32} showStatus />
          <span className="member-text">
            <span className="member-name">
              {name}
              {m.id === me?.id ? <span className="member-you"> (you)</span> : null}
            </span>
            {sub ? <span className="member-sub">{sub}</span> : null}
          </span>
        </button>
        {canManage && m.id !== me?.id ? (
          <button type="button" className="icon-btn icon-btn-sm member-remove" onClick={() => remove(m)} aria-label={`Remove ${name}`}>
            <Icon name="x" size={16} />
          </button>
        ) : null}
      </li>
    );
  };

  return (
    <div className="panel-inner">
      <PanelHeader title="Members" sub={`${channel.members.length} in this conversation`} />
      <div className="panel-scroll panel-pad">
        {channel.kind !== "dm" ? (
          <button type="button" className="btn btn-block" onClick={() => openDialog({ kind: "addMembers", channelId: channel.id })}>
            <Icon name="plus" size={18} />
            Add people or AI employees
          </button>
        ) : null}
        <h3 className="panel-section-title">People</h3>
        <ul className="member-list" role="list">
          {people.map(row)}
        </ul>
        {bots.length ? (
          <>
            <h3 className="panel-section-title">AI employees</h3>
            <ul className="member-list" role="list">
              {bots.map(row)}
            </ul>
          </>
        ) : null}
      </div>
    </div>
  );
}
