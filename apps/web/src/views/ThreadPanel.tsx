import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { PanelHeader } from "../components/PanelHeader";
import { channelTitle } from "../lib/names";
import { plural } from "../lib/format";
import { loadThread } from "../state/actions";
import { useStore, type State } from "../state/store";
import { Composer } from "./Composer";
import { MessageRow } from "./Message";

const GROUP_GAP_MS = 5 * 60_000;
const EMPTY: string[] = [];

export function ThreadPanel({ channelId, rootId }: { channelId: string; rootId: string }) {
  const root = useStore((s) => s.messages[rootId]);
  const list = useStore((s) => s.lists[`t:${rootId}`]);
  const messages = useStore((s) => s.messages);
  const channel = useStore((s) => s.channels[channelId]);
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const me = useStore((s) => s.me);
  const scroller = useRef<HTMLDivElement>(null);
  const ids = list?.ids ?? EMPTY;
  const last = ids.length ? messages[ids[ids.length - 1]!] : undefined;
  const lastSig = last ? `${last.id}:${last.text.length}` : "";

  useEffect(() => {
    void loadThread(channelId, rootId);
  }, [channelId, rootId]);

  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastSig, list?.loaded]);

  const rows = useMemo(() => {
    return ids.map((id, i) => {
      const m = messages[id];
      const p = i > 0 ? messages[ids[i - 1]!] : undefined;
      const continued =
        !!m &&
        !!p &&
        p.author.type === m.author.type &&
        p.author.id === m.author.id &&
        new Date(m.createdAt).getTime() - new Date(p.createdAt).getTime() < GROUP_GAP_MS;
      return { id, continued };
    });
  }, [ids, messages]);

  const where = channel ? channelTitle({ users, agents, me } as State, channel) : "";
  const count = root?.replyCount ?? ids.length;

  return (
    <div className="panel-inner">
      <PanelHeader title="Thread" sub={channel ? `${channel.kind === "channel" ? "#" : ""}${where}` : undefined} />
      <div className="panel-scroll thread-scroll" ref={scroller}>
        {root ? (
          <div className="thread-root" role="list">
            <MessageRow id={rootId} continued={false} inThread isRoot />
          </div>
        ) : null}
        <div className="thread-count" role="separator">
          <span>{count > 0 ? plural(count, "reply", "replies") : "No replies yet"}</span>
        </div>
        <div className="msg-list" role="list" aria-label="Replies">
          {list?.loading && !list.loaded ? (
            <div className="msg-loading">
              <span className="spinner" />
            </div>
          ) : null}
          {rows.map((r) => (
            <MessageRow key={r.id} id={r.id} continued={r.continued} inThread />
          ))}
        </div>
      </div>
      <div className="panel-composer">
        <Composer channelId={channelId} threadRootId={rootId} placeholder="Reply in thread" />
      </div>
    </div>
  );
}
