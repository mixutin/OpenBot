import { memo, useEffect, useState } from "react";
import type { AgentActivity } from "@openbot/shared";
import { Icon, type IconName } from "../components/Icon";
import { formatClock, formatDuration, plural } from "../lib/format";

const KIND_ICON: Record<AgentActivity["kind"], IconName> = {
  thinking: "think",
  tool: "tool",
  search: "search",
  fetch: "globe",
  shell: "terminal",
  file: "file",
  desktop: "pointer",
  mcp: "plug",
  message: "message",
  call: "phone",
  approval: "shield",
  error: "alert",
};

const VISIBLE_WHILE_WORKING = 4;

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function Step({ a, current, offset }: { a: AgentActivity; current: boolean; offset?: string }) {
  return (
    <li className={`trail-step${current ? " is-current" : ""}${a.kind === "error" ? " is-error" : ""}`}>
      <span className="trail-node">
        <Icon name={KIND_ICON[a.kind] ?? "tool"} size={14} />
      </span>
      <span className="trail-text">
        <span className="trail-label">{a.label}</span>
        {a.detail ? <span className="trail-detail">{a.detail}</span> : null}
      </span>
      {offset ? <span className="trail-offset">{offset}</span> : null}
    </li>
  );
}

/**
 * The agent work trail: a live, compact list of what the agent is doing while it works,
 * collapsing into one quiet summary line when the reply is done.
 */
export const WorkTrail = memo(function WorkTrail({
  steps,
  working,
  startedAt,
  durationMs,
  stopped,
  onStop,
}: {
  steps: AgentActivity[];
  working: boolean;
  startedAt: string;
  durationMs?: number;
  stopped?: boolean;
  onStop?: () => void;
}) {
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const now = useNow(working);
  const start = Math.min(new Date(startedAt).getTime(), new Date(steps[0]?.at ?? startedAt).getTime());

  if (working) {
    const hidden = showAll ? 0 : Math.max(0, steps.length - VISIBLE_WHILE_WORKING);
    const shown = steps.slice(hidden);
    return (
      <div className="trail is-working">
        <div className="trail-head">
          <span className="trail-head-label">Working</span>
          <span className="trail-clock">{formatClock(now - start)}</span>
          {onStop ? (
            <button type="button" className="trail-stop" onClick={onStop}>
              <Icon name="stop" size={14} />
              Stop
            </button>
          ) : null}
        </div>
        <ol className="trail-steps" aria-label="Steps so far">
          {hidden > 0 ? (
            <li className="trail-more">
              <button type="button" onClick={() => setShowAll(true)}>
                {plural(hidden, "earlier step")}
              </button>
            </li>
          ) : null}
          {shown.length === 0 ? (
            <li className="trail-step is-current">
              <span className="trail-node">
                <Icon name="think" size={14} />
              </span>
              <span className="trail-text">
                <span className="trail-label">Getting started</span>
              </span>
            </li>
          ) : (
            shown.map((a, i) => <Step key={a.id} a={a} current={i === shown.length - 1} />)
          )}
        </ol>
      </div>
    );
  }

  if (steps.length === 0) return null;
  const last = steps[steps.length - 1]!;
  const total = durationMs ?? Math.max(0, new Date(last.at).getTime() - start);
  const summary = `${stopped ? "Stopped after" : "Worked for"} ${formatDuration(total)}, ${plural(steps.length, "step")}`;

  return (
    <div className={`trail is-done${expanded ? " is-expanded" : ""}`}>
      <button type="button" className="trail-summary" aria-expanded={expanded} onClick={() => setExpanded((e) => !e)}>
        <Icon name="chevronRight" size={14} className="trail-chevron" />
        <span>{summary}</span>
      </button>
      {expanded ? (
        <ol className="trail-steps" aria-label="Steps">
          {steps.map((a) => (
            <Step key={a.id} a={a} current={false} offset={formatClock(new Date(a.at).getTime() - start)} />
          ))}
        </ol>
      ) : null}
    </div>
  );
});
