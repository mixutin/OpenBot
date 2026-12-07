import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { Icon } from "../components/Icon";
import { MentionProvider, type MentionInfo } from "../components/Markdown";
import { channelPath, navigate, parseRoute } from "../lib/router";
import { retryRealtime } from "../state/actions";
import { getState, openDialog, openPanel, setState, useStore } from "../state/store";
import { Conversation } from "./Conversation";
import { Dialogs } from "./Dialogs";
import { Sidebar } from "./Sidebar";
import { ThreadPanel } from "./ThreadPanel";
import { MembersPanel } from "./MembersPanel";
import { AgentPanel } from "./AgentPanel";
import { PeopleView } from "./PeopleView";
import { SettingsView } from "./SettingsView";
import { UsageView } from "./UsageView";

const DesktopPanel = lazy(() => import("./DesktopPanel"));

function ConnectionBanner() {
  const conn = useStore((s) => s.connection);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (conn.state !== "closed") return;
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, [conn.state]);
  if (conn.state !== "closed") return null;
  const secs = Math.max(0, Math.ceil((conn.retryAt - now) / 1000));
  return (
    <div className="conn-banner" role="status">
      <span className="conn-dot" aria-hidden="true" />
      <span>
        Connection to the server lost. {secs > 0 ? `Reconnecting in ${secs} s.` : "Reconnecting."}
      </span>
      <button type="button" className="conn-retry" onClick={retryRealtime}>
        Retry now
      </button>
    </div>
  );
}

function Home() {
  const channels = useStore((s) => s.channels);
  const target = useMemo(() => {
    const last = localStorage.getItem("openbot.lastChannel");
    if (last && channels[last]) return last;
    const list = Object.values(channels).filter((c) => !c.archived);
    return (list.find((c) => c.kind === "channel" && c.name === "general") ?? list.find((c) => c.kind === "channel") ?? list[0])?.id;
  }, [channels]);
  useEffect(() => {
    if (target) navigate(channelPath(target), { replace: true });
  }, [target]);
  if (target) return null;
  return (
    <div className="view-center">
      <div className="empty">
        <p className="empty-title">Nothing here yet</p>
        <p className="empty-body">Create a channel for your team or start a conversation with an AI employee.</p>
        <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
          <button type="button" className="btn" onClick={() => openDialog({ kind: "channel" })}>
            Create a channel
          </button>
          <button type="button" className="btn btn-primary" onClick={() => openDialog({ kind: "agent" })}>
            New AI employee
          </button>
        </div>
      </div>
    </div>
  );
}

function Panel() {
  const panel = useStore((s) => s.panel);
  if (!panel) return null;
  let content;
  switch (panel.kind) {
    case "thread":
      content = <ThreadPanel channelId={panel.channelId} rootId={panel.rootId} />;
      break;
    case "members":
      content = <MembersPanel channelId={panel.channelId} />;
      break;
    case "agent":
      content = <AgentPanel agentId={panel.agentId} />;
      break;
    case "desktop":
      content = (
        <Suspense fallback={<div className="panel-loading"><span className="spinner" /></div>}>
          <DesktopPanel agentId={panel.agentId} />
        </Suspense>
      );
      break;
  }
  return (
    <aside className={`panel panel-${panel.kind}`} aria-label="Details">
      {content}
    </aside>
  );
}

export function Workspace() {
  const path = useStore((s) => s.path);
  const drawerOpen = useStore((s) => s.drawerOpen);
  const hasPanel = useStore((s) => s.panel !== null);
  const wideDesktop = useStore((s) => s.panel?.kind === "desktop");
  const route = parseRoute(path);
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  const meId = useStore((s) => s.me?.id);
  const mentionInfo = useMemo<MentionInfo>(() => {
    const handles: MentionInfo["handles"] = {};
    for (const u of Object.values(users)) handles[u.handle.toLowerCase()] = u.id === meId ? "me" : "user";
    for (const a of Object.values(agents)) handles[a.handle.toLowerCase()] = "agent";
    return { handles };
  }, [users, agents, meId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        const s = getState();
        setState({ dialog: s.dialog?.kind === "switcher" ? null : { kind: "switcher" } });
        return;
      }
      if (e.key === "Escape" && !e.defaultPrevented) {
        const s = getState();
        if (s.dialog) return;
        if (document.querySelector(".menu")) return;
        if (s.editingId) return;
        if (s.drawerOpen) setState({ drawerOpen: false });
        else if (s.panel) openPanel(null);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  // Panels belong to the conversation they were opened from.
  useEffect(() => {
    const p = getState().panel;
    if (!p) return;
    if ((p.kind === "thread" || p.kind === "members") && !(route.name === "channel" && route.channelId === p.channelId)) {
      openPanel(null);
    }
  }, [path]); // eslint-disable-line react-hooks/exhaustive-deps

  let view;
  switch (route.name) {
    case "channel":
      view = <Conversation key={route.channelId} channelId={route.channelId} />;
      break;
    case "settings":
      view = <SettingsView />;
      break;
    case "usage":
      view = <UsageView />;
      break;
    case "people":
      view = <PeopleView />;
      break;
    default:
      view = <Home />;
  }

  return (
    <MentionProvider value={mentionInfo}>
    <div className={`app${hasPanel ? " has-panel" : ""}${wideDesktop ? " has-wide-panel" : ""}${drawerOpen ? " drawer-open" : ""}`}>
      <Sidebar />
      <div className="drawer-scrim" onClick={() => setState({ drawerOpen: false })} aria-hidden="true" />
      <main className="main">
        <ConnectionBanner />
        {view}
      </main>
      <Panel />
      <Dialogs />
    </div>
    </MentionProvider>
  );
}

export function DrawerButton() {
  return (
    <button type="button" className="icon-btn drawer-btn" onClick={() => setState({ drawerOpen: true })} aria-label="Open sidebar">
      <Icon name="menu" />
    </button>
  );
}
