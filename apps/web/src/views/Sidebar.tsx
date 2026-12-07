import { useMemo, useState, type ReactNode } from "react";
import type { Agent, Channel } from "@openbot/shared";
import { Avatar } from "../components/Avatar";
import { Icon } from "../components/Icon";
import { MenuButton, type MenuEntry } from "../components/Menu";
import { channelPath, navigate, parseRoute } from "../lib/router";
import { channelTitle, dmAgentId, otherMembers } from "../lib/names";
import { openConversationWith, signOut } from "../state/actions";
import { openDialog, useStore, type State } from "../state/store";

function isMac(): boolean {
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
}

export const modKey = () => (isMac() ? "⌘" : "Ctrl");

function Section({
  id,
  title,
  onAdd,
  addLabel,
  children,
}: {
  id: string;
  title: string;
  onAdd?: () => void;
  addLabel?: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(() => localStorage.getItem(`openbot.section.${id}`) !== "closed");
  const toggle = () => {
    setOpen((o) => {
      localStorage.setItem(`openbot.section.${id}`, o ? "closed" : "open");
      return !o;
    });
  };
  return (
    <section className="side-section" aria-labelledby={`side-${id}`}>
      <div className="side-section-head">
        <button type="button" className="side-section-toggle" onClick={toggle} aria-expanded={open} id={`side-${id}`}>
          <Icon name={open ? "chevronDown" : "chevronRight"} size={16} />
          <span>{title}</span>
        </button>
        {onAdd ? (
          <button type="button" className="icon-btn icon-btn-xs side-add" onClick={onAdd} aria-label={addLabel}>
            <Icon name="plus" size={16} />
          </button>
        ) : null}
      </div>
      {open ? (
        <ul className="side-list" role="list">
          {children}
        </ul>
      ) : null}
    </section>
  );
}

function Item({
  active,
  unread,
  mentions,
  icon,
  label,
  trailing,
  onClick,
  title,
}: {
  active: boolean;
  unread: boolean;
  mentions: number;
  icon: ReactNode;
  label: string;
  trailing?: ReactNode;
  onClick: () => void;
  title?: string;
}) {
  return (
    <li>
      <button
        type="button"
        className={`side-item${active ? " is-active" : ""}${unread ? " is-unread" : ""}`}
        aria-current={active ? "page" : undefined}
        onClick={onClick}
        title={title}
      >
        <span className="side-item-icon">{icon}</span>
        <span className="side-item-label">{label}</span>
        {trailing}
        {mentions > 0 ? (
          <span className="side-badge" aria-label={`${mentions} unread mention${mentions === 1 ? "" : "s"}`}>
            {mentions > 99 ? "99+" : mentions}
          </span>
        ) : null}
      </button>
    </li>
  );
}

const selectChannels = (s: State) => s.channels;

export function Sidebar() {
  const boot = useStore((s) => s.boot);
  const me = useStore((s) => s.me);
  const channels = useStore(selectChannels);
  const agents = useStore((s) => s.agents);
  const users = useStore((s) => s.users);
  const path = useStore((s) => s.path);
  const route = parseRoute(path);
  const activeId = route.name === "channel" ? route.channelId : null;
  const isAdmin = me?.role === "owner" || me?.role === "admin";

  const { named, dms, agentDms } = useMemo(() => {
    const state = { channels, agents, users, me } as State;
    const all = Object.values(channels).filter((c) => !c.archived);
    const named = all.filter((c) => c.kind === "channel").sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
    const agentDms = new Map<string, Channel>();
    const dms: Channel[] = [];
    for (const c of all) {
      if (c.kind === "channel") continue;
      const agentId = dmAgentId(state, c);
      if (agentId) agentDms.set(agentId, c);
      else dms.push(c);
    }
    dms.sort((a, b) => (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt));
    return { named, dms, agentDms };
  }, [channels, agents, users, me]);

  const agentList = useMemo(
    () => Object.values(agents).sort((a, b) => a.name.localeCompare(b.name)),
    [agents],
  );

  const stateForNames = { channels, agents, users, me } as State;

  const menu: MenuEntry[] = [
    { label: "Profile and theme", icon: "user", onSelect: () => openDialog({ kind: "profile" }) },
    { label: "People and invites", icon: "users", onSelect: () => navigate("/people"), hidden: boot?.mode === "individual" && !isAdmin },
    { label: "Usage", icon: "chart", onSelect: () => navigate("/usage") },
    { label: "Workspace settings", icon: "settings", onSelect: () => navigate("/settings"), hidden: !isAdmin },
    "separator",
    { label: "Browse channels", icon: "hash", onSelect: () => openDialog({ kind: "browse" }) },
    ...(boot?.mode === "enterprise"
      ? (["separator", { label: "Sign out", icon: "logout", onSelect: () => void signOut() }] as MenuEntry[])
      : []),
  ];

  return (
    <nav className="sidebar" aria-label="Workspace">
      <div className="side-top">
        <MenuButton label="Workspace menu" items={menu} className="ws-button">
          <span className="ws-name">{boot?.workspaceName ?? "OpenBot"}</span>
          <Icon name="chevronDown" size={16} />
        </MenuButton>
        <button type="button" className="icon-btn" onClick={() => openDialog({ kind: "message" })} aria-label="New message">
          <Icon name="compose" />
        </button>
      </div>

      <button type="button" className="jump" onClick={() => openDialog({ kind: "switcher" })}>
        <Icon name="search" size={16} />
        <span>Jump to</span>
        <kbd>{modKey()} K</kbd>
      </button>

      <div className="side-scroll">
        <Section id="channels" title="Channels" onAdd={() => openDialog({ kind: "channel" })} addLabel="Create a channel">
          {named.map((c) => (
            <Item
              key={c.id}
              active={c.id === activeId}
              unread={c.unreadCount > 0}
              mentions={c.mentionCount}
              icon={<Icon name={c.isPrivate ? "lock" : "hash"} size={16} />}
              label={c.name ?? "untitled"}
              onClick={() => navigate(channelPath(c.id))}
            />
          ))}
          {named.length === 0 ? <li className="side-empty">No channels yet</li> : null}
        </Section>

        <Section id="dms" title="Direct messages" onAdd={() => openDialog({ kind: "message" })} addLabel="New direct message or group">
          {dms.map((c) => {
            const others = otherMembers(stateForNames, c);
            const first = others[0];
            return (
              <Item
                key={c.id}
                active={c.id === activeId}
                unread={c.unreadCount > 0}
                mentions={c.kind === "dm" ? c.unreadCount : c.mentionCount}
                icon={
                  others.length > 1 ? (
                    <span className="side-group-count">{others.length}</span>
                  ) : first ? (
                    <Avatar member={first} size={20} showStatus />
                  ) : null
                }
                label={channelTitle(stateForNames, c)}
                onClick={() => navigate(channelPath(c.id))}
              />
            );
          })}
          {dms.length === 0 ? <li className="side-empty">No conversations yet</li> : null}
        </Section>

        <Section id="agents" title="AI employees" onAdd={() => openDialog({ kind: "agent" })} addLabel="New AI employee">
          {agentList.map((a: Agent) => {
            const dm = agentDms.get(a.id);
            return (
              <Item
                key={a.id}
                active={!!dm && dm.id === activeId}
                unread={!!dm && dm.unreadCount > 0}
                mentions={dm?.unreadCount ?? 0}
                icon={<Avatar member={{ type: "agent", id: a.id }} size={20} showStatus working={false} />}
                label={a.name}
                title={a.title ? `${a.name}, ${a.title}` : a.name}
                trailing={a.status === "working" ? <span className="side-working">Working</span> : null}
                onClick={() => (dm ? navigate(channelPath(dm.id)) : void openConversationWith([{ type: "agent", id: a.id }]))}
              />
            );
          })}
          {agentList.length === 0 ? (
            <li>
              <button type="button" className="side-cta" onClick={() => openDialog({ kind: "agent" })}>
                Create your first AI employee
              </button>
            </li>
          ) : null}
        </Section>
      </div>

      {me ? (
        <div className="side-me">
          <button type="button" className="side-me-button" onClick={() => openDialog({ kind: "profile" })} aria-label="Your profile">
            <Avatar member={{ type: "user", id: me.id }} size={32} />
            <span className="side-me-text">
              <span className="side-me-name">{me.name}</span>
              <span className="side-me-title">{me.title || (boot?.mode === "individual" ? "Individual mode" : me.email)}</span>
            </span>
          </button>
        </div>
      ) : null}
    </nav>
  );
}
