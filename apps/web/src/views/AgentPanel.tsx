import { useEffect, useMemo, useState } from "react";
import { MODEL_CHOICES, type AgentActivity, type AgentConnector, type McpServer, type RuntimeInfo } from "@openbot/shared";
import { api, errorMessage } from "../api/client";
import { Avatar } from "../components/Avatar";
import { Switch } from "../components/Field";
import { Icon, type IconName } from "../components/Icon";
import { PanelHeader } from "../components/PanelHeader";
import { accessSummary, PLATFORM_NAME, splitDetail, statusLabel } from "../lib/connectors";
import { formatDuration, formatTime, formatWhen } from "../lib/format";
import { openConversationWith, refreshRuntime, removeConnector, setAgentConnectors, upsertCalls, upsertConnector } from "../state/actions";
import { CALL_STATUS, callLive } from "./CallDialog";
import { openDialog, openPanel, setState, toast, useStore } from "../state/store";

const STATUS_LABEL: Record<string, string> = {
  idle: "Ready",
  starting: "Starting",
  working: "Working",
  stopped: "Stopped",
  error: "Needs attention",
};

const RUNTIME_LABEL: Record<RuntimeInfo["state"], string> = {
  missing: "Not created yet",
  stopped: "Stopped",
  starting: "Starting",
  running: "Running",
  error: "Error",
};

const CAPS: { key: "desktop" | "web" | "shell" | "phone"; icon: IconName; label: string }[] = [
  { key: "desktop", icon: "monitor", label: "Desktop and browser" },
  { key: "web", icon: "globe", label: "Web search" },
  { key: "shell", icon: "terminal", label: "Shell and files" },
  { key: "phone", icon: "phone", label: "Phone calls" },
];

export const mcpChanged = new EventTarget();

function ConnectorRow({ c, agentName }: { c: AgentConnector; agentName: string }) {
  const st = statusLabel(c);
  const { text, invite } = splitDetail(c.detail);
  const name = PLATFORM_NAME[c.platform];
  const model = c.config.model ? (MODEL_CHOICES.find((m) => m.id === c.config.model)?.label ?? c.config.model) : null;

  const toggle = async (enabled: boolean) => {
    upsertConnector({ ...c, enabled, status: enabled ? "connecting" : "stopped", detail: enabled ? undefined : c.detail });
    try {
      upsertConnector(await api.updateConnector(c.agentId, c.id, { enabled }));
    } catch (err) {
      upsertConnector(c);
      toast(`Could not ${enabled ? "turn on" : "turn off"} the ${name} bot: ${errorMessage(err)}`, "error");
    }
  };

  const remove = () =>
    openDialog({
      kind: "confirm",
      title: `Remove the ${name} bot?`,
      body: `People can no longer reach ${agentName} through it. Its saved token is deleted. Conversations in ${name} stay there.`,
      confirmLabel: "Remove bot",
      danger: true,
      onConfirm: async () => {
        try {
          await api.deleteConnector(c.agentId, c.id);
          removeConnector(c.id);
        } catch (err) {
          toast(`Could not remove the ${name} bot: ${errorMessage(err)}`, "error");
        }
      },
    });

  return (
    <li className="mcp-row conn-row">
      <Icon name="message" size={18} className="mcp-icon" />
      <div className="mcp-text">
        <span className="conn-head">
          <span className="mcp-name">{name}</span>
          <span className={`tag${st.tone ? ` tag-${st.tone}` : ""}`}>{st.label}</span>
        </span>
        {c.enabled && text ? <span className={`conn-detail${c.status === "error" ? " is-error" : ""}`}>{text}</span> : null}
        {c.enabled && invite && c.status === "connected" ? (
          <a className="conn-invite link" href={invite} target="_blank" rel="noreferrer">
            Invite it to a Discord server
            <Icon name="external" size={14} />
          </a>
        ) : null}
        <span className="mcp-sub">
          {accessSummary(c)}
          {model ? ` · ${model}` : ""}
          {c.config.requireMention === false ? " · Answers every message" : ""}
        </span>
      </div>
      <div className="mcp-actions">
        <Switch checked={c.enabled} onChange={(v) => void toggle(v)} label={`${name} bot on`} />
        <button type="button" className="icon-btn icon-btn-sm" onClick={() => openDialog({ kind: "connector", agentId: c.agentId, connectorId: c.id })} aria-label={`Edit ${name} bot`}>
          <Icon name="edit" size={16} />
        </button>
        <button type="button" className="icon-btn icon-btn-sm" onClick={remove} aria-label={`Remove ${name} bot`}>
          <Icon name="trash" size={16} />
        </button>
      </div>
    </li>
  );
}

function ConnectorList({ agentId, agentName }: { agentId: string; agentName: string }) {
  const all = useStore((s) => s.connectors);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = useMemo(() => Object.values(all).filter((c) => c.agentId === agentId).sort((a, b) => a.createdAt.localeCompare(b.createdAt)), [all, agentId]);

  useEffect(() => {
    let alive = true;
    setLoaded(false);
    api
      .connectors(agentId)
      .then((l) => {
        if (!alive) return;
        setAgentConnectors(agentId, l);
        setError(null);
        setLoaded(true);
      })
      .catch((err) => alive && setError(errorMessage(err)));
    return () => {
      alive = false;
    };
  }, [agentId]);

  return (
    <section className="ap-section">
      <div className="ap-section-head">
        <h3 className="panel-section-title">Outside chat apps</h3>
        <button type="button" className="btn btn-sm btn-ghost" onClick={() => openDialog({ kind: "connector", agentId })}>
          <Icon name="plus" size={16} />
          Add
        </button>
      </div>
      {error ? <p className="field-error">{error}</p> : null}
      {!loaded && !error ? <p className="help">Loading bots</p> : null}
      {loaded && list.length === 0 ? (
        <p className="help">Not connected. Give {agentName} a Discord, Telegram or Slack bot so people can talk to it there.</p>
      ) : null}
      {list.length > 0 ? (
        <ul className="mcp-list" role="list">
          {list.map((c) => (
            <ConnectorRow key={c.id} c={c} agentName={agentName} />
          ))}
        </ul>
      ) : null}
    </section>
  );
}

function CallList({ agentId, agentName }: { agentId: string; agentName: string }) {
  const all = useStore((s) => s.calls);
  const users = useStore((s) => s.users);
  const list = useMemo(
    () =>
      Object.values(all)
        .filter((c) => c.agentId === agentId)
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .slice(0, 3),
    [all, agentId],
  );

  useEffect(() => {
    api
      .calls(50)
      .then(upsertCalls)
      .catch(() => {
        /* the list is a nice-to-have */
      });
  }, [agentId]);

  if (!list.length) return <p className="help">No calls yet. Calls {agentName} makes or takes show up here.</p>;
  return (
    <ol className="ap-activity call-list" role="list">
      {list.map((c) => {
        const st = CALL_STATUS[c.status];
        const who = c.userId ? users[c.userId]?.name : undefined;
        return (
          <li key={c.id} title={c.reason || undefined}>
            <span className="call-row-head">
              <span className="ap-activity-label">
                {c.direction === "inbound" ? `${who ?? c.number} called` : `Called ${who ?? c.number}`}
              </span>
              <span className={`tag${st.tone ? ` tag-${st.tone}` : ""}`}>
                {callLive(c) ? <span className="call-pulse" aria-hidden="true" /> : null}
                {st.label}
              </span>
            </span>
            <span className="ap-activity-meta">
              {formatWhen(c.startedAt)}
              {c.endedAt && c.status === "completed" ? `, ${formatDuration(new Date(c.endedAt).getTime() - new Date(c.startedAt).getTime())}` : ""}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function McpList({ agentId, canEdit }: { agentId: string; canEdit: boolean }) {
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .mcpServers(agentId)
        .then((s) => alive && (setServers(s), setError(null)))
        .catch((err) => alive && setError(errorMessage(err)));
    void load();
    mcpChanged.addEventListener("change", load);
    return () => {
      alive = false;
      mcpChanged.removeEventListener("change", load);
    };
  }, [agentId]);

  const toggle = async (s: McpServer, enabled: boolean) => {
    setServers((list) => list?.map((x) => (x.id === s.id ? { ...x, enabled } : x)) ?? null);
    try {
      await api.updateMcp(agentId, s.id, { enabled });
    } catch (err) {
      setServers((list) => list?.map((x) => (x.id === s.id ? { ...x, enabled: !enabled } : x)) ?? null);
      toast(`Could not update ${s.name}: ${errorMessage(err)}`, "error");
    }
  };

  const remove = (s: McpServer) =>
    openDialog({
      kind: "confirm",
      title: `Remove ${s.name}?`,
      body: "The AI employee loses access to its tools. Saved secrets for this connection are deleted.",
      confirmLabel: "Remove connection",
      danger: true,
      onConfirm: async () => {
        try {
          await api.deleteMcp(agentId, s.id);
          setServers((list) => list?.filter((x) => x.id !== s.id) ?? null);
        } catch (err) {
          toast(`Could not remove ${s.name}: ${errorMessage(err)}`, "error");
        }
      },
    });

  return (
    <section className="ap-section">
      <div className="ap-section-head">
        <h3 className="panel-section-title">Tool connections (MCP)</h3>
        {canEdit ? (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => openDialog({ kind: "mcp", agentId })}>
            <Icon name="plus" size={16} />
            Add
          </button>
        ) : null}
      </div>
      {error ? <p className="field-error">{error}</p> : null}
      {servers === null && !error ? <p className="help">Loading connections</p> : null}
      {servers && servers.length === 0 ? (
        <p className="help">No connections. MCP servers give this AI employee extra tools, such as your issue tracker or a database.</p>
      ) : null}
      {servers && servers.length > 0 ? (
        <ul className="mcp-list" role="list">
          {servers.map((s) => (
            <li key={s.id} className="mcp-row">
              <Icon name="plug" size={18} className="mcp-icon" />
              <div className="mcp-text">
                <span className="mcp-name">{s.name}</span>
                <span className="mcp-sub">
                  {s.transport === "stdio" ? [s.command, ...(s.args ?? [])].join(" ") : s.url}
                </span>
                {s.envKeys.length || s.headerKeys.length ? (
                  <span className="mcp-secrets">
                    <Icon name="key" size={14} />
                    {[...s.envKeys, ...s.headerKeys].join(", ")} set
                  </span>
                ) : null}
              </div>
              {canEdit ? (
                <div className="mcp-actions">
                  <Switch checked={s.enabled} onChange={(v) => void toggle(s, v)} label={`${s.name} enabled`} />
                  <button type="button" className="icon-btn icon-btn-sm" onClick={() => openDialog({ kind: "mcp", agentId, mcpId: s.id })} aria-label={`Edit ${s.name}`}>
                    <Icon name="edit" size={16} />
                  </button>
                  <button type="button" className="icon-btn icon-btn-sm" onClick={() => remove(s)} aria-label={`Remove ${s.name}`}>
                    <Icon name="trash" size={16} />
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function AgentPanel({ agentId }: { agentId: string }) {
  const agent = useStore((s) => s.agents[agentId]);
  const runtime = useStore((s) => s.runtimes[agentId]);
  const me = useStore((s) => s.me);
  const messages = useStore((s) => s.messages);
  const activity = useStore((s) => s.activity);
  const channels = useStore((s) => s.channels);
  const owner = useStore((s) => (agent ? s.users[agent.ownerId] : undefined));
  const phoneReady = useStore((s) => s.boot?.features.phone ?? false);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    void refreshRuntime(agentId);
  }, [agentId]);

  const recent = useMemo(() => {
    const out: { a: AgentActivity; channel: string }[] = [];
    for (const m of Object.values(messages)) {
      if (m.author.type !== "agent" || m.author.id !== agentId) continue;
      const steps = activity[m.id] ?? m.metadata.activity ?? [];
      const ch = channels[m.channelId];
      const where = ch?.kind === "channel" ? `#${ch.name}` : "Direct message";
      for (const a of steps) out.push({ a, channel: where });
    }
    out.sort((x, y) => y.a.at.localeCompare(x.a.at));
    return out.slice(0, 6);
  }, [messages, activity, channels, agentId]);

  if (!agent) {
    return (
      <div className="panel-inner">
        <PanelHeader title="AI employee" />
        <div className="empty">
          <p className="empty-title">This AI employee was removed</p>
        </div>
      </div>
    );
  }

  const canEdit = me?.id === agent.ownerId || me?.role === "owner" || me?.role === "admin";
  const model = MODEL_CHOICES.find((m) => m.id === agent.model)?.label ?? agent.model;
  const state = runtime?.state;

  const act = async (action: "start" | "stop" | "reset") => {
    setBusy(action);
    try {
      const r = await api.runtimeAction(agent.id, action);
      if (r && typeof r === "object" && "state" in r) setState((s) => ({ runtimes: { ...s.runtimes, [agent.id]: r } }));
      else await refreshRuntime(agent.id);
    } catch (err) {
      toast(`Could not ${action} the environment: ${errorMessage(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const reset = () =>
    openDialog({
      kind: "confirm",
      title: `Reset ${agent.name}'s environment?`,
      body:
        agent.runtime === "docker"
          ? "This deletes the container and its files, then creates a fresh one. Conversations and settings stay."
          : "This empties the agent's folder on this computer. Conversations and settings stay.",
      confirmLabel: "Reset environment",
      danger: true,
      onConfirm: () => act("reset"),
    });

  const desktopReady = agent.runtime === "docker" && agent.capabilities.desktop;
  const isAdmin = me?.role === "owner" || me?.role === "admin";
  const canCall = agent.capabilities.phone && phoneReady && (isAdmin || me?.id === agent.ownerId);
  const fullAccess = agent.runtime === "local" && !!agent.capabilities.fullAccess;

  return (
    <div className="panel-inner">
      <PanelHeader
        title="AI employee"
        actions={
          canEdit ? (
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => openDialog({ kind: "agent", agentId: agent.id })}>
              <Icon name="edit" size={16} />
              Edit
            </button>
          ) : null
        }
      />
      <div className="panel-scroll">
        <div className="ap-hero">
          <Avatar member={{ type: "agent", id: agent.id }} size={64} />
          <div className="ap-hero-text">
            <h3 className="ap-name">{agent.name}</h3>
            <p className="ap-title">{agent.title || "AI employee"}</p>
            <p className="ap-meta">
              <span className={`ap-status is-${agent.status}`}>
                <span className="ap-status-dot" />
                {STATUS_LABEL[agent.status] ?? agent.status}
              </span>
              <span>@{agent.handle}</span>
            </p>
          </div>
        </div>
        <div className="ap-cta">
          <button type="button" className="btn btn-sm" onClick={() => void openConversationWith([{ type: "agent", id: agent.id }])}>
            <Icon name="message" size={16} />
            Message
          </button>
          {desktopReady ? (
            <button type="button" className="btn btn-sm" onClick={() => openPanel({ kind: "desktop", agentId: agent.id })}>
              <Icon name="monitor" size={16} />
              Open desktop
            </button>
          ) : null}
          {canCall ? (
            <button type="button" className="btn btn-sm" onClick={() => openDialog({ kind: "call", agentId: agent.id })}>
              <Icon name="phone" size={16} />
              Call someone
            </button>
          ) : null}
        </div>

        <section className="ap-section">
          <h3 className="panel-section-title">Environment</h3>
          <div className="ap-env">
            <div className="ap-env-row">
              <span className="ap-env-kind">
                <Icon name={agent.runtime === "docker" ? "monitor" : fullAccess ? "alert" : "file"} size={18} />
                {agent.runtime === "docker" ? "Isolated container with desktop" : fullAccess ? "This computer, full access" : "This computer, sandboxed folder"}
              </span>
              <span className={`tag ${state === "running" ? "tag-success" : state === "error" ? "tag-danger" : state === "starting" ? "tag-brass" : ""}`}>
                {state ? RUNTIME_LABEL[state] : "Checking"}
              </span>
            </div>
            {runtime?.detail ? <p className="help">{runtime.detail}</p> : null}
            {canEdit ? (
              <div className="ap-env-actions">
                {state === "running" || state === "starting" ? (
                  <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void act("stop")}>
                    {busy === "stop" ? <span className="spinner" /> : <Icon name="power" size={16} />}
                    Stop
                  </button>
                ) : (
                  <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void act("start")}>
                    {busy === "start" ? <span className="spinner" /> : <Icon name="play" size={16} />}
                    Start
                  </button>
                )}
                <button type="button" className="btn btn-sm btn-ghost" disabled={!!busy} onClick={reset}>
                  {busy === "reset" ? <span className="spinner" /> : <Icon name="refresh" size={16} />}
                  Reset
                </button>
              </div>
            ) : null}
          </div>
        </section>

        <section className="ap-section">
          <h3 className="panel-section-title">Setup</h3>
          <dl className="ap-facts">
            <dt>Model</dt>
            <dd>{model}</dd>
            <dt>Effort</dt>
            <dd className="ap-cap">{agent.effort}</dd>
            <dt>Visible to</dt>
            <dd>{agent.visibility === "workspace" ? "Everyone in the workspace" : `Only ${owner?.id === me?.id ? "you" : (owner?.name ?? "the owner")}`}</dd>
            <dt>Can use</dt>
            <dd>
              <ul className="ap-caps" role="list">
                {CAPS.filter((c) => agent.capabilities[c.key]).map((c) => (
                  <li key={c.key}>
                    <Icon name={c.icon} size={16} />
                    {c.label}
                  </li>
                ))}
                {fullAccess ? (
                  <li>
                    <Icon name="shield" size={16} />
                    {agent.capabilities.sudo ? "Full access, with sudo" : "Full access to this computer"}
                  </li>
                ) : null}
                {!CAPS.some((c) => agent.capabilities[c.key]) && !fullAccess ? <li>Chat only</li> : null}
              </ul>
            </dd>
          </dl>
          {agent.instructions ? <p className="ap-instructions">{agent.instructions}</p> : null}
        </section>

        <section className="ap-section">
          <h3 className="panel-section-title">Recent activity</h3>
          {recent.length === 0 ? (
            <p className="help">Nothing yet. Steps from {agent.name}'s work show up here.</p>
          ) : (
            <ol className="ap-activity" role="list">
              {recent.map(({ a, channel }) => (
                <li key={a.id}>
                  <span className="ap-activity-label">{a.label}</span>
                  <span className="ap-activity-meta">
                    {channel}, {formatTime(a.at)}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </section>

        {agent.capabilities.phone && (phoneReady || canEdit) ? (
          <section className="ap-section">
            <h3 className="panel-section-title">Phone calls</h3>
            {phoneReady ? (
              <CallList agentId={agent.id} agentName={agent.name} />
            ) : (
              <p className="help">Phone calls aren't set up for this workspace yet. An admin can turn them on in workspace settings.</p>
            )}
          </section>
        ) : null}

        {canEdit ? <ConnectorList agentId={agent.id} agentName={agent.name} /> : null}

        <McpList agentId={agent.id} canEdit={canEdit} />
      </div>
    </div>
  );
}
