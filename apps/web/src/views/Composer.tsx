import { useEffect, useMemo, useRef, useState } from "react";
import type { MemberRef } from "@openbot/shared";
import { Avatar } from "../components/Avatar";
import { Icon } from "../components/Icon";
import { sendMessage, sendTyping } from "../state/actions";
import { drafts, getState, setState, useStore } from "../state/store";

interface Suggestion {
  ref: MemberRef;
  name: string;
  handle: string;
  detail: string;
  inChannel: boolean;
}

const TRIGGER = /(^|\s)@([\w.-]*)$/;

export function Composer({
  channelId,
  threadRootId,
  placeholder,
  autoFocus = true,
}: {
  channelId: string;
  threadRootId?: string;
  placeholder: string;
  autoFocus?: boolean;
}) {
  const draftKey = threadRootId ? `t:${threadRootId}` : channelId;
  const [text, setText] = useState(() => drafts.get(draftKey) ?? "");
  const [query, setQuery] = useState<string | null>(null);
  const [sel, setSel] = useState(0);
  const [sending, setSending] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const lastTyping = useRef(0);
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const channel = useStore((s) => s.channels[channelId]);
  const meId = useStore((s) => s.me?.id);

  useEffect(() => {
    if (autoFocus && window.matchMedia("(min-width: 768px)").matches) ref.current?.focus();
  }, [autoFocus, channelId]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, Math.max(160, window.innerHeight * 0.4))}px`;
  }, [text]);

  const suggestions = useMemo<Suggestion[]>(() => {
    if (query === null) return [];
    const q = query.toLowerCase();
    const inChannel = new Set(channel?.members.map((m) => `${m.type}:${m.id}`) ?? []);
    const all: Suggestion[] = [
      ...Object.values(agents).map((a) => ({
        ref: { type: "agent" as const, id: a.id },
        name: a.name,
        handle: a.handle,
        detail: a.title ? `AI employee, ${a.title}` : "AI employee",
        inChannel: inChannel.has(`agent:${a.id}`),
      })),
      ...Object.values(users)
        .filter((u) => !u.disabled && u.id !== meId)
        .map((u) => ({
          ref: { type: "user" as const, id: u.id },
          name: u.name,
          handle: u.handle,
          detail: u.title || "Person",
          inChannel: inChannel.has(`user:${u.id}`),
        })),
    ];
    const score = (s: Suggestion) => {
      const h = s.handle.toLowerCase();
      const n = s.name.toLowerCase();
      if (!q) return s.inChannel ? 0 : 1;
      if (h.startsWith(q) || n.startsWith(q)) return s.inChannel ? 0 : 1;
      if (n.split(/\s+/).some((p) => p.startsWith(q))) return 2;
      if (h.includes(q) || n.includes(q)) return 3;
      return 99;
    };
    return all
      .map((s) => ({ s, k: score(s) }))
      .filter((x) => x.k < 99)
      .sort((a, b) => a.k - b.k || a.s.name.localeCompare(b.s.name))
      .slice(0, 8)
      .map((x) => x.s);
  }, [query, agents, users, channel, meId]);

  const updateQuery = (value: string, caret: number) => {
    const m = TRIGGER.exec(value.slice(0, caret));
    setQuery(m ? m[2]! : null);
    setSel(0);
  };

  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const v = e.target.value;
    setText(v);
    drafts.set(draftKey, v);
    updateQuery(v, e.target.selectionStart);
    const now = Date.now();
    if (v && now - lastTyping.current > 3000) {
      lastTyping.current = now;
      sendTyping(channelId);
    }
  };

  const pick = (s: Suggestion) => {
    const el = ref.current;
    if (!el) return;
    const caret = el.selectionStart;
    const before = text.slice(0, caret).replace(TRIGGER, (_m, lead: string) => `${lead}@${s.handle} `);
    const next = before + text.slice(caret);
    setText(next);
    drafts.set(draftKey, next);
    setQuery(null);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(before.length, before.length);
    });
  };

  const submit = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setSending(true);
    setText("");
    drafts.delete(draftKey);
    setQuery(null);
    const ok = await sendMessage(channelId, t, threadRootId);
    setSending(false);
    if (!ok) {
      setText(t);
      drafts.set(draftKey, t);
    }
    ref.current?.focus();
  };

  const editLast = () => {
    const s = getState();
    const list = s.lists[draftKey];
    if (!list || !s.me) return false;
    for (let i = list.ids.length - 1; i >= 0; i--) {
      const m = s.messages[list.ids[i]!];
      if (m && m.author.type === "user" && m.author.id === s.me.id && !m.deleted) {
        setState({ editingId: m.id });
        return true;
      }
    }
    return false;
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (suggestions.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSel((i) => (i + 1) % suggestions.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSel((i) => (i - 1 + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        pick(suggestions[sel]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setQuery(null);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void submit();
      return;
    }
    if (e.key === "ArrowUp" && !text) {
      if (editLast()) e.preventDefault();
    }
  };

  const listId = `mentions-${draftKey}`;
  const canSend = text.trim().length > 0 && !sending;

  return (
    <div className="composer-wrap">
      {suggestions.length ? (
        <div className="mention-pop" role="listbox" id={listId} aria-label="People and AI employees">
          {suggestions.map((s, i) => (
            <div
              key={`${s.ref.type}:${s.ref.id}`}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === sel}
              className="mention-option"
              onMouseDown={(e) => {
                e.preventDefault();
                pick(s);
              }}
              onMouseEnter={() => setSel(i)}
            >
              <Avatar member={s.ref} size={24} />
              <span className="mention-name">{s.name}</span>
              <span className="mention-handle">@{s.handle}</span>
              <span className={`mention-detail${s.ref.type === "agent" ? " is-agent" : ""}`}>{s.detail}</span>
              {!s.inChannel && channel?.kind === "channel" ? <span className="mention-out">Not in channel</span> : null}
            </div>
          ))}
        </div>
      ) : null}
      <div className="composer">
        <textarea
          ref={ref}
          className="composer-input"
          rows={1}
          value={text}
          placeholder={placeholder}
          aria-label={placeholder}
          aria-autocomplete="list"
          aria-controls={suggestions.length ? listId : undefined}
          aria-activedescendant={suggestions.length ? `${listId}-${sel}` : undefined}
          onChange={onChange}
          onKeyDown={onKeyDown}
          onSelect={(e) => updateQuery(e.currentTarget.value, e.currentTarget.selectionStart)}
          onBlur={() => setTimeout(() => setQuery(null), 120)}
        />
        <button type="button" className={`composer-send${canSend ? " is-ready" : ""}`} onClick={() => void submit()} disabled={!canSend} aria-label="Send message">
          <Icon name="send" size={18} />
        </button>
      </div>
    </div>
  );
}
