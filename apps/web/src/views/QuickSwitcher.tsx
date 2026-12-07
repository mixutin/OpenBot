import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MemberRef } from "@openbot/shared";
import { Avatar } from "../components/Avatar";
import { useFocusTrap } from "../components/Dialog";
import { Icon } from "../components/Icon";
import { channelTitle, dmAgentId, otherMembers } from "../lib/names";
import { channelPath, navigate } from "../lib/router";
import { openConversationWith } from "../state/actions";
import { closeDialog, useStore, type State } from "../state/store";

interface Entry {
  key: string;
  label: string;
  detail: string;
  icon: React.ReactNode;
  unread: boolean;
  run: () => void;
}

export function QuickSwitcher() {
  const channels = useStore((s) => s.channels);
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const me = useStore((s) => s.me);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);

  const entries = useMemo<Entry[]>(() => {
    const st = { channels, users, agents, me } as State;
    const out: Entry[] = [];
    const seen = new Set<string>();
    const chans = Object.values(channels)
      .filter((c) => !c.archived)
      .sort((a, b) => (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? ""));
    for (const c of chans) {
      const others = otherMembers(st, c);
      const agentId = dmAgentId(st, c);
      if (c.kind === "dm" && others[0]) seen.add(`${others[0].type}:${others[0].id}`);
      out.push({
        key: c.id,
        label: channelTitle(st, c),
        detail: c.kind === "channel" ? "Channel" : agentId ? `AI employee${agents[agentId]?.title ? `, ${agents[agentId]!.title}` : ""}` : c.kind === "dm" ? "Direct message" : "Group",
        icon:
          c.kind === "channel" ? (
            <span className="qs-icon">
              <Icon name={c.isPrivate ? "lock" : "hash"} size={16} />
            </span>
          ) : others.length === 1 ? (
            <Avatar member={others[0]!} size={24} />
          ) : (
            <span className="qs-icon qs-count">{others.length}</span>
          ),
        unread: c.unreadCount > 0,
        run: () => navigate(channelPath(c.id)),
      });
    }
    const addMember = (ref: MemberRef, label: string, detail: string) => {
      if (seen.has(`${ref.type}:${ref.id}`)) return;
      out.push({
        key: `${ref.type}:${ref.id}`,
        label,
        detail,
        icon: <Avatar member={ref} size={24} />,
        unread: false,
        run: () => void openConversationWith([ref]),
      });
    };
    for (const a of Object.values(agents)) addMember({ type: "agent", id: a.id }, a.name, `AI employee${a.title ? `, ${a.title}` : ""}`);
    for (const u of Object.values(users)) if (u.id !== me?.id && !u.disabled) addMember({ type: "user", id: u.id }, u.name, u.title || "Person");
    return out;
  }, [channels, users, agents, me]);

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return entries.slice(0, 10);
    return entries
      .map((e) => {
        const l = e.label.toLowerCase();
        const score = l.startsWith(s) ? 0 : l.split(/[\s,]+/).some((w) => w.startsWith(s)) ? 1 : l.includes(s) ? 2 : 99;
        return { e, score };
      })
      .filter((x) => x.score < 99)
      .sort((a, b) => a.score - b.score)
      .slice(0, 12)
      .map((x) => x.e);
  }, [q, entries]);

  const choose = (e: Entry | undefined) => {
    if (!e) return;
    closeDialog();
    e.run();
  };

  return createPortal(
    <div className="overlay overlay-top" onMouseDown={(e) => e.target === e.currentTarget && closeDialog()}>
      <div ref={ref} className="dialog qs" role="dialog" aria-modal="true" aria-label="Jump to a conversation">
        <div className="qs-search">
          <Icon name="search" size={18} />
          <input
            data-autofocus
            className="qs-input"
            placeholder="Jump to a channel, person or AI employee"
            value={q}
            role="combobox"
            aria-expanded="true"
            aria-controls="qs-list"
            aria-activedescendant={filtered[sel] ? `qs-${sel}` : undefined}
            onChange={(e) => {
              setQ(e.target.value);
              setSel(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSel((i) => Math.min(filtered.length - 1, i + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSel((i) => Math.max(0, i - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                choose(filtered[sel]);
              } else if (e.key === "Escape") {
                e.preventDefault();
                closeDialog();
              }
            }}
          />
          <kbd>Esc</kbd>
        </div>
        <div className="qs-list" id="qs-list" role="listbox" aria-label="Results">
          {filtered.length === 0 ? <p className="qs-empty">No matches for "{q}"</p> : null}
          {filtered.map((e, i) => (
            <div
              key={e.key}
              id={`qs-${i}`}
              role="option"
              aria-selected={i === sel}
              className={`qs-item${e.unread ? " is-unread" : ""}`}
              onMouseMove={() => setSel(i)}
              onClick={() => choose(e)}
            >
              {e.icon}
              <span className="qs-label">{e.label}</span>
              <span className="qs-detail">{e.detail}</span>
            </div>
          ))}
        </div>
        <div className="qs-foot">
          <span>
            <kbd>↑</kbd> <kbd>↓</kbd> to move
          </span>
          <span>
            <kbd>Enter</kbd> to open
          </span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
