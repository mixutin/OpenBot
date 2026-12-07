import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Message } from "@openbot/shared";
import { Icon } from "../components/Icon";
import { dayKey, formatDay } from "../lib/format";
import { loadHistory, loadOlder, markChannelRead } from "../state/actions";
import { useStore } from "../state/store";
import { MessageRow } from "./Message";

const GROUP_GAP_MS = 5 * 60_000;
const EMPTY_IDS: string[] = [];

interface Row {
  id: string;
  continued: boolean;
  day?: string;
  unread?: boolean;
}

function buildRows(ids: string[], messages: Record<string, Message>, unreadAfter: string | null, meId?: string): Row[] {
  const rows: Row[] = [];
  let prev: Message | undefined;
  let unreadPlaced = false;
  for (const id of ids) {
    const m = messages[id];
    if (!m) continue;
    const row: Row = { id, continued: false };
    if (!prev || dayKey(prev.createdAt) !== dayKey(m.createdAt)) row.day = formatDay(m.createdAt);
    if (
      unreadAfter !== null &&
      !unreadPlaced &&
      id > unreadAfter &&
      !(m.author.type === "user" && m.author.id === meId)
    ) {
      row.unread = true;
      unreadPlaced = true;
    }
    row.continued =
      !!prev &&
      !row.day &&
      !row.unread &&
      prev.author.type !== "system" &&
      m.author.type !== "system" &&
      prev.author.type === m.author.type &&
      prev.author.id === m.author.id &&
      new Date(m.createdAt).getTime() - new Date(prev.createdAt).getTime() < GROUP_GAP_MS &&
      !(prev.replyCount && prev.replyCount > 0) &&
      !prev.metadata.approvalId;
    rows.push(row);
    prev = m;
  }
  return rows;
}

export function MessageList({ channelId, intro }: { channelId: string; intro: React.ReactNode }) {
  const list = useStore((s) => s.lists[channelId]);
  const messages = useStore((s) => s.messages);
  const meId = useStore((s) => s.me?.id);
  const unreadAfter = useStore((s) => s.unreadMarker[channelId] ?? null);
  const ids = list?.ids ?? EMPTY_IDS;
  const scroller = useRef<HTMLDivElement>(null);
  const topSentinel = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const prevFirst = useRef<string | undefined>(undefined);
  const prevHeight = useRef(0);
  const didInitialScroll = useRef(false);
  const [showJump, setShowJump] = useState(false);

  const rows = useMemo(() => buildRows(ids, messages, unreadAfter, meId), [ids, messages, unreadAfter, meId]);
  const last = ids.length ? messages[ids[ids.length - 1]!] : undefined;
  const lastSig = last ? `${last.id}:${last.text.length}:${last.status}` : "";

  const atBottom = () => {
    const el = scroller.current;
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);

  // Initial position: the unread divider if there is one, else the bottom.
  useLayoutEffect(() => {
    if (didInitialScroll.current || !list?.loaded) return;
    didInitialScroll.current = true;
    const el = scroller.current;
    const divider = el?.querySelector<HTMLElement>(".unread-divider");
    if (el && divider) {
      el.scrollTop = Math.max(0, divider.offsetTop - el.clientHeight * 0.3);
      stick.current = atBottom();
    } else {
      scrollToBottom();
    }
    prevFirst.current = ids[0];
    prevHeight.current = el?.scrollHeight ?? 0;
  }, [list?.loaded, ids, scrollToBottom]);

  // Keep position when older messages are prepended; follow new messages when at the bottom.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !didInitialScroll.current) return;
    if (prevFirst.current && ids[0] !== prevFirst.current && ids.indexOf(prevFirst.current) > 0) {
      el.scrollTop += el.scrollHeight - prevHeight.current;
    } else if (stick.current) {
      el.scrollTop = el.scrollHeight;
    }
    prevFirst.current = ids[0];
    prevHeight.current = el.scrollHeight;
  }, [ids, lastSig]);

  useEffect(() => {
    if (!list?.loaded) return;
    if (stick.current && document.visibilityState === "visible") markChannelRead(channelId);
  }, [lastSig, list?.loaded, channelId]);

  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === "visible" && atBottom()) markChannelRead(channelId);
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onVis);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onVis);
    };
  }, [channelId]);

  // Content or width changes (panel opened, images, code blocks) keep the bottom pinned.
  useEffect(() => {
    const root = scroller.current;
    const content = listRef.current;
    if (!root || !content) return;
    const ro = new ResizeObserver(() => {
      if (stick.current && didInitialScroll.current) root.scrollTop = root.scrollHeight;
    });
    ro.observe(root);
    ro.observe(content);
    return () => ro.disconnect();
  }, [list?.loaded]);

  useEffect(() => {
    const el = topSentinel.current;
    const root = scroller.current;
    if (!el || !root) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && didInitialScroll.current) {
          prevHeight.current = root.scrollHeight;
          void loadOlder(channelId);
        }
      },
      { root, rootMargin: "400px 0px 0px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [channelId, list?.loaded]);

  const onScroll = () => {
    const bottom = atBottom();
    stick.current = bottom;
    const el = scroller.current;
    setShowJump(!!el && el.scrollHeight - el.scrollTop - el.clientHeight > 600);
    if (bottom) markChannelRead(channelId);
  };

  if (list?.error && !list.loaded) {
    return (
      <div className="msg-scroller">
        <div className="empty">
          <p className="empty-title">Could not load messages</p>
          <p className="empty-body">{list.error}</p>
          <button type="button" className="btn" onClick={() => void loadHistory(channelId, { fresh: true })}>
            Try again
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="msg-scroll-wrap">
      <div className="msg-scroller" ref={scroller} onScroll={onScroll}>
        <div ref={topSentinel} className="msg-sentinel" />
        {list?.loaded && !list.hasMore ? intro : null}
        {list?.loading ? (
          <div className="msg-loading" role="status">
            <span className="spinner" aria-hidden="true" />
            <span className="sr-only">Loading messages</span>
          </div>
        ) : null}
        <div className="msg-list" role="list" aria-label="Messages" ref={listRef}>
          {rows.map((r) => (
            <Fragment key={r.id}>
              {r.day ? (
                <div className="day-divider" role="separator">
                  <span>{r.day}</span>
                </div>
              ) : null}
              {r.unread ? (
                <div className="unread-divider" role="separator" aria-label="New messages">
                  <span>New</span>
                </div>
              ) : null}
              <MessageRow id={r.id} continued={r.continued} />
            </Fragment>
          ))}
        </div>
        <div className="msg-bottom-pad" />
      </div>
      {showJump ? (
        <button
          type="button"
          className="jump-latest"
          onClick={() => {
            stick.current = true;
            scrollToBottom(true);
          }}
        >
          <Icon name="arrowDown" size={16} />
          Jump to latest
        </button>
      ) : null}
    </div>
  );
}
