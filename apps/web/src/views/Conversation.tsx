import { useEffect, useMemo } from "react";
import type { Channel } from "@openbot/shared";
import { Avatar } from "../components/Avatar";
import { Icon } from "../components/Icon";
import { MenuButton, type MenuEntry } from "../components/Menu";
import { channelTitle, dmAgentId, memberName, otherMembers } from "../lib/names";
import { navigate } from "../lib/router";
import { api, errorMessage } from "../api/client";
import { loadHistory, refreshRuntime, upsertChannel } from "../state/actions";
import { getState, openDialog, openPanel, setState, toast, useStore, type State } from "../state/store";
import { Composer } from "./Composer";
import { MessageList } from "./MessageList";
import { DrawerButton } from "./Workspace";

function useNames() {
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const me = useStore((s) => s.me);
  return useMemo(() => ({ users, agents, me }) as State, [users, agents, me]);
}

function TypingRow({ channelId }: { channelId: string }) {
  const typing = useStore((s) => s.typing[channelId]);
  const names = useNames();
  const who = Object.keys(typing ?? {}).map((k) => {
    const [type, id] = k.split(":") as ["user" | "agent", string];
    return memberName(names, { type, id }).split(" ")[0];
  });
  let text = "";
  if (who.length === 1) text = `${who[0]} is typing`;
  else if (who.length === 2) text = `${who[0]} and ${who[1]} are typing`;
  else if (who.length > 2) text = "Several people are typing";
  return (
    <div className="typing" aria-live="polite">
      {text ? (
        <>
          <span className="typing-dots" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          {text}
        </>
      ) : null}
    </div>
  );
}

function Intro({ channel }: { channel: Channel }) {
  const names = useNames();
  const agentId = dmAgentId(names, channel);
  const agent = agentId ? names.agents[agentId] : undefined;
  const title = channelTitle(names, channel);
  if (agent) {
    return (
      <div className="conv-intro">
        <Avatar member={{ type: "agent", id: agent.id }} size={56} working={false} />
        <h2 className="conv-intro-title">{agent.name}</h2>
        <p className="conv-intro-body">
          {agent.title ? `${agent.title}. ` : ""}This is the start of your conversation with {agent.name}. Ask for anything in their line of work;
          they will show you each step while they work.
        </p>
      </div>
    );
  }
  if (channel.kind === "channel") {
    return (
      <div className="conv-intro">
        <h2 className="conv-intro-title">
          <Icon name={channel.isPrivate ? "lock" : "hash"} size={20} /> {title}
        </h2>
        <p className="conv-intro-body">
          This is the start of #{title}.{channel.topic ? ` ${channel.topic.replace(/[.\s]*$/, ".")}` : ""} Mention an AI employee with @ to bring them
          into the conversation.
        </p>
      </div>
    );
  }
  return (
    <div className="conv-intro">
      <h2 className="conv-intro-title">{title}</h2>
      <p className="conv-intro-body">
        This is the start of your conversation. AI employees here answer when you mention them with @.
      </p>
    </div>
  );
}

function Header({ channel }: { channel: Channel }) {
  const names = useNames();
  const panel = useStore((s) => s.panel);
  const me = useStore((s) => s.me);
  const features = useStore((s) => s.boot?.features);
  const title = channelTitle(names, channel);
  const others = otherMembers(names, channel);
  const agentId = dmAgentId(names, channel);
  const agent = agentId ? names.agents[agentId] : undefined;
  const isAdmin = me?.role === "owner" || me?.role === "admin";
  const desktopCapable = agent && agent.runtime === "docker" && agent.capabilities.desktop && features?.docker !== false;

  const leave = () =>
    openDialog({
      kind: "confirm",
      title: `Leave #${title}?`,
      body: channel.isPrivate ? "You will need an invitation from a member to join again." : "You can join again from Browse channels.",
      confirmLabel: "Leave channel",
      onConfirm: async () => {
        try {
          await api.leaveChannel(channel.id);
          setState((s) => {
            const channels = { ...s.channels };
            delete channels[channel.id];
            return { channels };
          });
          navigate("/", { replace: true });
        } catch (err) {
          toast(`Could not leave the channel: ${errorMessage(err)}`, "error");
        }
      },
    });

  const menu: MenuEntry[] =
    channel.kind === "channel"
      ? [
          { label: "Edit name and topic", icon: "edit", onSelect: () => openDialog({ kind: "editChannel", channelId: channel.id }), hidden: !isAdmin && channel.createdBy !== me?.id },
          { label: "Add people or AI employees", icon: "users", onSelect: () => openDialog({ kind: "addMembers", channelId: channel.id }) },
          "separator",
          { label: "Leave channel", icon: "logout", onSelect: leave, danger: true },
        ]
      : [
          { label: "Add people or AI employees", icon: "users", onSelect: () => openDialog({ kind: "addMembers", channelId: channel.id }), hidden: channel.kind === "dm" },
          { label: "Name this group", icon: "edit", onSelect: () => openDialog({ kind: "editChannel", channelId: channel.id }), hidden: channel.kind === "dm" },
          { label: "AI employee profile", icon: "info", onSelect: () => agent && openPanel({ kind: "agent", agentId: agent.id }), hidden: !agent },
        ];

  const toggleMembers = () =>
    openPanel(panel?.kind === "members" && panel.channelId === channel.id ? null : { kind: "members", channelId: channel.id });

  return (
    <header className="conv-header">
      <DrawerButton />
      <div className="conv-title-wrap">
        {agent ? (
          <button type="button" className="conv-title conv-title-btn" onClick={() => openPanel({ kind: "agent", agentId: agent.id })}>
            <Avatar member={{ type: "agent", id: agent.id }} size={24} showStatus working={false} />
            <span className="conv-name">{agent.name}</span>
            {agent.title ? <span className="conv-topic">{agent.title}</span> : null}
          </button>
        ) : (
          <div className="conv-title">
            {channel.kind === "channel" ? (
              <Icon name={channel.isPrivate ? "lock" : "hash"} size={18} className="conv-icon" />
            ) : others.length === 1 ? (
              <Avatar member={others[0]!} size={24} showStatus />
            ) : null}
            <h1 className="conv-name">{title}</h1>
            {channel.topic ? (
              <span className="conv-topic" title={channel.topic}>
                {channel.topic}
              </span>
            ) : null}
          </div>
        )}
      </div>
      <div className="conv-actions">
        {agent ? (
          <>
            {desktopCapable ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost conv-desktop-btn"
                aria-pressed={panel?.kind === "desktop" && panel.agentId === agent.id}
                onClick={() => {
                  void refreshRuntime(agent.id);
                  openPanel(panel?.kind === "desktop" && panel.agentId === agent.id ? null : { kind: "desktop", agentId: agent.id });
                }}
              >
                <Icon name="monitor" size={18} />
                <span>Desktop</span>
              </button>
            ) : null}
            <button
              type="button"
              className="icon-btn"
              aria-label="AI employee profile"
              aria-pressed={panel?.kind === "agent" && panel.agentId === agent.id}
              onClick={() => openPanel(panel?.kind === "agent" && panel.agentId === agent.id ? null : { kind: "agent", agentId: agent.id })}
            >
              <Icon name="info" />
            </button>
          </>
        ) : (
          <button
            type="button"
            className="member-stack-btn"
            onClick={toggleMembers}
            aria-label={`Members: ${channel.members.length}`}
            aria-pressed={panel?.kind === "members"}
          >
            <span className="avatar-stack">
              {channel.members.slice(0, 3).map((m) => (
                <Avatar key={`${m.type}:${m.id}`} member={m} size={24} working={false} />
              ))}
            </span>
            <span className="member-count">{channel.members.length}</span>
          </button>
        )}
        {menu.some((m) => m !== "separator" && !("heading" in m) && !m.hidden) ? (
          <MenuButton label="Conversation options" items={menu} align="end">
            <Icon name="more" />
          </MenuButton>
        ) : null}
      </div>
    </header>
  );
}

function NotJoined({ channelId }: { channelId: string }) {
  const known = useStore((s) => Object.keys(s.channels).length > 0);
  const join = async () => {
    try {
      const c = await api.joinChannel(channelId);
      upsertChannel(c);
      void loadHistory(channelId, { fresh: true });
    } catch (err) {
      toast(`Could not open the channel: ${errorMessage(err)}`, "error");
    }
  };
  return (
    <div className="view-center">
      <DrawerButtonFloating />
      <div className="empty">
        <p className="empty-title">{known ? "This conversation is not in your list" : "Loading"}</p>
        {known ? (
          <>
            <p className="empty-body">It may be a public channel you have not joined, or it was archived or deleted.</p>
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              <button type="button" className="btn" onClick={() => navigate("/", { replace: true })}>
                Go to the workspace
              </button>
              <button type="button" className="btn btn-primary" onClick={join}>
                Join channel
              </button>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}

function DrawerButtonFloating() {
  return (
    <div className="floating-drawer">
      <DrawerButton />
    </div>
  );
}

export function Conversation({ channelId }: { channelId: string }) {
  const channel = useStore((s) => s.channels[channelId]);
  const names = useNames();

  useEffect(() => {
    const c = getState().channels[channelId];
    setState((s) => ({
      unreadMarker: { ...s.unreadMarker, [channelId]: c && c.unreadCount > 0 ? (c.lastReadId ?? "") : null },
    }));
    if (c) {
      localStorage.setItem("openbot.lastChannel", channelId);
      void loadHistory(channelId);
    }
  }, [channelId, !!channel]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!channel) return;
    const title = channelTitle(names, channel);
    document.title = `${channel.kind === "channel" ? "#" : ""}${title} - OpenBot`;
    return () => {
      document.title = "OpenBot";
    };
  }, [channel, names]);

  if (!channel) return <NotJoined channelId={channelId} />;

  const title = channelTitle(names, channel);
  const placeholder = channel.kind === "channel" ? `Message #${title}` : `Message ${title}`;

  return (
    <div className="conv">
      <Header channel={channel} />
      <MessageList channelId={channelId} intro={<Intro channel={channel} />} />
      <div className="conv-bottom">
        <TypingRow channelId={channelId} />
        <Composer channelId={channelId} placeholder={placeholder} />
      </div>
    </div>
  );
}
