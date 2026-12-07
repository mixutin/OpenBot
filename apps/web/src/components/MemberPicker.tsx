import { useMemo, useState } from "react";
import type { MemberRef } from "@openbot/shared";
import { useStore } from "../state/store";
import { Avatar } from "./Avatar";
import { Icon } from "./Icon";

/** Search and pick any mix of people and AI employees. */
export function MemberPicker({
  selected,
  onChange,
  exclude = [],
  autoFocus = true,
}: {
  selected: MemberRef[];
  onChange: (m: MemberRef[]) => void;
  exclude?: MemberRef[];
  autoFocus?: boolean;
}) {
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const meId = useStore((s) => s.me?.id);
  const [q, setQ] = useState("");
  const key = (m: MemberRef) => `${m.type}:${m.id}`;
  const sel = new Set(selected.map(key));
  const ex = new Set(exclude.map(key));

  const options = useMemo(() => {
    const all = [
      ...Object.values(users)
        .filter((u) => u.id !== meId && !u.disabled)
        .map((u) => ({ ref: { type: "user" as const, id: u.id }, name: u.name, sub: u.title || `@${u.handle}`, handle: u.handle })),
      ...Object.values(agents).map((a) => ({ ref: { type: "agent" as const, id: a.id }, name: a.name, sub: a.title ? `AI employee, ${a.title}` : "AI employee", handle: a.handle })),
    ].filter((o) => !ex.has(key(o.ref)));
    const s = q.trim().toLowerCase();
    return all
      .filter((o) => !s || o.name.toLowerCase().includes(s) || o.handle.includes(s))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [users, agents, meId, q, exclude]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (ref: MemberRef) => {
    onChange(sel.has(key(ref)) ? selected.filter((m) => key(m) !== key(ref)) : [...selected, ref]);
  };

  const nameOf = (m: MemberRef) => (m.type === "agent" ? agents[m.id]?.name : users[m.id]?.name) ?? "Unknown";

  return (
    <div className="picker">
      <div className="picker-box">
        {selected.map((m) => (
          <span className="chip" key={key(m)}>
            <Avatar member={m} size={18} working={false} />
            {nameOf(m)}
            <button type="button" className="chip-x" onClick={() => toggle(m)} aria-label={`Remove ${nameOf(m)}`}>
              <Icon name="x" size={14} />
            </button>
          </span>
        ))}
        <input
          className="picker-input"
          value={q}
          data-autofocus={autoFocus || undefined}
          placeholder={selected.length ? "Add more" : "Search people and AI employees"}
          aria-label="Search people and AI employees"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Backspace" && !q && selected.length) onChange(selected.slice(0, -1));
            if (e.key === "Enter" && options[0]) {
              e.preventDefault();
              toggle(options[0].ref);
              setQ("");
            }
          }}
        />
      </div>
      <ul className="picker-list" role="listbox" aria-multiselectable="true" aria-label="People and AI employees">
        {options.length === 0 ? <li className="picker-empty">No one matches "{q}"</li> : null}
        {options.map((o) => {
          const on = sel.has(key(o.ref));
          return (
            <li key={key(o.ref)} role="option" aria-selected={on}>
              <button type="button" className="picker-option" onClick={() => toggle(o.ref)}>
                <Avatar member={o.ref} size={28} working={false} />
                <span className="picker-text">
                  <span className="picker-name">{o.name}</span>
                  <span className="picker-sub">{o.sub}</span>
                </span>
                <span className={`check${on ? " is-on" : ""}`} aria-hidden="true">
                  {on ? <Icon name="check" size={14} /> : null}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
