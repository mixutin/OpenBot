import { useCallback, useEffect, useRef, useState } from "react";
import RFB from "@novnc/novnc";
import { wsUrl } from "../api/transport";
import { api, errorMessage } from "../api/client";
import { Icon } from "../components/Icon";
import { refreshRuntime } from "../state/actions";
import { setState, toast, useStore } from "../state/store";

type Conn = "idle" | "connecting" | "connected" | "retrying" | "failed";

const MAX_RETRIES = 4;

/** Live view of an agent's desktop over noVNC. View-only unless the person takes control. */
export function DesktopView({ agentId, standalone }: { agentId: string; standalone?: boolean }) {
  const agent = useStore((s) => s.agents[agentId]);
  const runtime = useStore((s) => s.runtimes[agentId]);
  const screen = useRef<HTMLDivElement>(null);
  const rfb = useRef<RFB | null>(null);
  const retries = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [conn, setConn] = useState<Conn>("idle");
  const [control, setControl] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [starting, setStarting] = useState(false);
  const controlRef = useRef(control);
  controlRef.current = control;

  useEffect(() => {
    if (!runtime) void refreshRuntime(agentId);
  }, [agentId, runtime]);

  const canConnect = runtime?.state === "running" && runtime.desktop;

  useEffect(() => {
    if (!canConnect || !screen.current) return;
    setConn(retries.current > 0 ? "retrying" : "connecting");
    let client: RFB;
    try {
      client = new RFB(screen.current, wsUrl(`/api/agents/${encodeURIComponent(agentId)}/desktop`), { shared: true });
    } catch {
      setConn("failed");
      return;
    }
    client.viewOnly = !controlRef.current;
    client.scaleViewport = true;
    client.resizeSession = false;
    client.focusOnClick = true;
    client.background = "transparent";
    client.qualityLevel = 6;
    rfb.current = client;
    const onConnect = () => {
      retries.current = 0;
      setConn("connected");
    };
    const onDisconnect = (e: Event) => {
      const clean = (e as CustomEvent<{ clean: boolean }>).detail?.clean;
      rfb.current = null;
      if (retries.current < MAX_RETRIES) {
        const delay = 1000 * 2 ** retries.current;
        retries.current++;
        setConn("retrying");
        retryTimer.current = setTimeout(() => {
          void refreshRuntime(agentId);
          setAttempt((a) => a + 1);
        }, delay);
      } else {
        setConn("failed");
      }
      void clean;
    };
    client.addEventListener("connect", onConnect);
    client.addEventListener("disconnect", onDisconnect);
    return () => {
      client.removeEventListener("connect", onConnect);
      client.removeEventListener("disconnect", onDisconnect);
      if (retryTimer.current) clearTimeout(retryTimer.current);
      try {
        client.disconnect();
      } catch {
        /* already closed */
      }
      rfb.current = null;
    };
  }, [agentId, canConnect, attempt]);

  useEffect(() => {
    if (rfb.current) rfb.current.viewOnly = !control;
    if (control) rfb.current?.focus();
  }, [control]);

  const retry = useCallback(() => {
    retries.current = 0;
    void refreshRuntime(agentId);
    setAttempt((a) => a + 1);
  }, [agentId]);

  const start = async () => {
    setStarting(true);
    try {
      const r = await api.runtimeAction(agentId, "start");
      if (r && typeof r === "object" && "state" in r) setState((s) => ({ runtimes: { ...s.runtimes, [agentId]: r } }));
      else await refreshRuntime(agentId);
    } catch (err) {
      toast(`Could not start the environment: ${errorMessage(err)}`, "error");
    } finally {
      setStarting(false);
    }
  };

  const name = agent?.name ?? "This AI employee";
  let overlay: React.ReactNode = null;
  if (!runtime) {
    overlay = <State icon="monitor" title="Checking the environment" busy />;
  } else if (agent && agent.runtime !== "docker") {
    overlay = (
      <State
        icon="monitor"
        title="No desktop for this AI employee"
        body={`${name} works in a sandboxed folder on this computer, which has no desktop to show. Switch its environment to an isolated container to give it a desktop and browser.`}
      />
    );
  } else if (runtime.state === "missing" || runtime.state === "stopped") {
    overlay = (
      <State
        icon="power"
        title="The environment is stopped"
        body={`Start it to see ${name}'s desktop. It also starts on its own when ${name} gets work.`}
        action={
          <button type="button" className="btn btn-primary btn-sm" onClick={start} disabled={starting}>
            {starting ? <span className="spinner" /> : <Icon name="play" size={16} />}
            Start environment
          </button>
        }
      />
    );
  } else if (runtime.state === "starting") {
    overlay = <State icon="monitor" title="Starting the environment" body="This takes a few seconds the first time." busy />;
  } else if (runtime.state === "error") {
    overlay = (
      <State
        icon="alert"
        title="The environment has a problem"
        body={runtime.detail ?? "Try starting it again. If it keeps failing, reset it from the profile panel."}
        action={
          <button type="button" className="btn btn-sm" onClick={start} disabled={starting}>
            Start again
          </button>
        }
      />
    );
  } else if (!runtime.desktop) {
    overlay = (
      <State
        icon="monitor"
        title="Desktop is turned off"
        body={`Turn on "Desktop and browser" in ${name}'s settings to watch and control its screen.`}
      />
    );
  } else if (conn === "connecting") {
    overlay = <State icon="monitor" title="Connecting to the desktop" busy />;
  } else if (conn === "retrying") {
    overlay = <State icon="monitor" title="Connection dropped. Reconnecting" busy />;
  } else if (conn === "failed") {
    overlay = (
      <State
        icon="alert"
        title="Could not connect to the desktop"
        body="The environment is running but its desktop did not answer. It may still be starting."
        action={
          <button type="button" className="btn btn-sm" onClick={retry}>
            <Icon name="refresh" size={16} />
            Try again
          </button>
        }
      />
    );
  }

  return (
    <div className={`desktop${standalone ? " is-standalone" : ""}${control ? " is-control" : ""}`}>
      <div className="desktop-bar">
        <span className={`desktop-live${conn === "connected" ? " is-on" : ""}`}>
          <span className="desktop-live-dot" />
          {conn === "connected"
            ? control
              ? "You have control"
              : "Watching"
            : conn === "connecting" || conn === "retrying"
              ? "Connecting"
              : "Not connected"}
        </span>
        <div className="desktop-bar-actions">
          <button
            type="button"
            className={`btn btn-sm${control ? " btn-primary" : ""}`}
            aria-pressed={control}
            disabled={conn !== "connected"}
            onClick={() => setControl((c) => !c)}
          >
            <Icon name="pointer" size={16} />
            {control ? "Release control" : "Take control"}
          </button>
          {!standalone ? (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              aria-label="Open in a new window"
              title="Open in a new window"
              onClick={() => window.open(`/desktop/${encodeURIComponent(agentId)}`, `openbot-desktop-${agentId}`, "width=1280,height=820")}
            >
              <Icon name="external" size={16} />
            </button>
          ) : null}
        </div>
      </div>
      <div className="desktop-stage">
        <div className="desktop-screen" ref={screen} aria-label={`${name}'s desktop`} role="img" />
        {overlay ? <div className="desktop-overlay">{overlay}</div> : null}
      </div>
      {control ? <p className="desktop-hint">Your mouse and keyboard now act on {name}'s desktop. Release control when you are done so it can continue.</p> : null}
    </div>
  );
}

function State({ icon, title, body, action, busy }: { icon: "monitor" | "power" | "alert"; title: string; body?: string; action?: React.ReactNode; busy?: boolean }) {
  return (
    <div className="desktop-state" role="status">
      <span className="desktop-state-icon">{busy ? <span className="spinner" /> : <Icon name={icon} size={20} />}</span>
      <p className="desktop-state-title">{title}</p>
      {body ? <p className="desktop-state-body">{body}</p> : null}
      {action}
    </div>
  );
}
