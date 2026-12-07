import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { UsageRow } from "@openbot/shared";
import { api, errorMessage } from "../api/client";
import { Avatar } from "../components/Avatar";
import { ViewHeader } from "../components/ViewHeader";
import { formatCost, formatShortDay, formatTokens, isoDate } from "../lib/format";
import { useStore } from "../state/store";

type Preset = "7d" | "30d" | "month" | "90d";

const PRESETS: { id: Preset; label: string }[] = [
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "month", label: "This month" },
  { id: "90d", label: "90 days" },
];

function range(p: Preset): { from: string; to: string; days: string[] } {
  const to = new Date();
  const from = new Date(to);
  if (p === "month") from.setDate(1);
  else from.setDate(to.getDate() - ({ "7d": 6, "30d": 29, "90d": 89 } as const)[p]);
  const days: string[] = [];
  for (const d = new Date(from); d <= to; d.setDate(d.getDate() + 1)) days.push(isoDate(d));
  return { from: isoDate(from), to: isoDate(to), days };
}

interface Agg {
  key: string;
  input: number;
  output: number;
  requests: number;
  cost: number;
}

function aggregate(rows: UsageRow[], keyOf: (r: UsageRow) => string | null): Agg[] {
  const map = new Map<string, Agg>();
  for (const r of rows) {
    const k = keyOf(r);
    if (!k) continue;
    const a = map.get(k) ?? { key: k, input: 0, output: 0, requests: 0, cost: 0 };
    a.input += r.inputTokens + r.cacheReadTokens + r.cacheWriteTokens;
    a.output += r.outputTokens;
    a.requests += r.requests;
    a.cost += r.costUsd;
    map.set(k, a);
  }
  return [...map.values()].sort((a, b) => b.cost - a.cost);
}

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const exp = 10 ** Math.floor(Math.log10(v));
  const n = v / exp;
  const step = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return step * exp;
}

function CostChart({ days, byDay }: { days: string[]; byDay: Map<string, Agg> }) {
  const wrap = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);

  useLayoutEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  const height = 220;
  const pad = { top: 12, right: 8, bottom: 28, left: 52 };
  const innerW = Math.max(100, width - pad.left - pad.right);
  const innerH = height - pad.top - pad.bottom;
  const values = days.map((d) => byDay.get(d)?.cost ?? 0);
  const max = niceMax(Math.max(...values, 0));
  const ticks = [0, max / 2, max];
  const slot = innerW / days.length;
  const gap = Math.max(2, Math.min(8, slot * 0.25));
  const barW = Math.max(2, slot - gap);
  const labelEvery = Math.ceil(days.length / Math.max(2, Math.floor(innerW / 64)));
  const tickLabel = (v: number) => (max < 1 ? `$${v.toFixed(2)}` : max < 10 ? `$${v.toFixed(1)}` : `$${Math.round(v)}`);

  const hv = hover !== null ? days[hover] : undefined;
  const hAgg = hv ? byDay.get(hv) : undefined;
  const hx = hover !== null ? pad.left + hover * slot + slot / 2 : 0;

  return (
    <div className="chart" ref={wrap}>
      <svg width={width} height={height} role="img" aria-label="Estimated cost per day" onMouseLeave={() => setHover(null)}>
        {ticks.map((t) => {
          const y = pad.top + innerH - (t / max) * innerH;
          return (
            <g key={t}>
              <line x1={pad.left} x2={pad.left + innerW} y1={y} y2={y} className={t === 0 ? "chart-base" : "chart-grid"} />
              <text x={pad.left - 8} y={y} dy="0.32em" textAnchor="end" className="chart-tick">
                {tickLabel(t)}
              </text>
            </g>
          );
        })}
        {values.map((v, i) => {
          const h = (v / max) * innerH;
          const x = pad.left + i * slot + gap / 2;
          const y = pad.top + innerH - h;
          const r = Math.min(4, barW / 2, h);
          return (
            <g key={days[i]}>
              {h > 0 ? (
                <path
                  className={`chart-bar${hover === i ? " is-hover" : ""}`}
                  d={`M${x},${pad.top + innerH} V${y + r} Q${x},${y} ${x + r},${y} H${x + barW - r} Q${x + barW},${y} ${x + barW},${y + r} V${pad.top + innerH} Z`}
                />
              ) : null}
              <rect
                x={pad.left + i * slot}
                y={pad.top}
                width={slot}
                height={innerH}
                fill="transparent"
                onMouseEnter={() => setHover(i)}
              />
              {i % labelEvery === 0 ? (
                <text x={pad.left + i * slot + slot / 2} y={height - 8} textAnchor="middle" className="chart-tick">
                  {formatShortDay(`${days[i]}T12:00:00`)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      {hv ? (
        <div className="chart-tip" style={{ left: Math.min(Math.max(hx, 90), width - 90) }} role="status">
          <span className="chart-tip-day">{formatShortDay(`${hv}T12:00:00`)}</span>
          <span className="chart-tip-value">{formatCost(hAgg?.cost ?? 0)}</span>
          <span className="chart-tip-sub">
            {formatTokens((hAgg?.input ?? 0) + (hAgg?.output ?? 0))} tokens · {hAgg?.requests ?? 0} requests
          </span>
        </div>
      ) : null}
    </div>
  );
}

function BreakdownTable({ title, rows, kind, total }: { title: string; rows: Agg[]; kind: "user" | "agent"; total: number }) {
  const users = useStore((s) => s.users);
  const agents = useStore((s) => s.agents);
  return (
    <section className="card">
      <div className="card-head">
        <h2 className="card-title">{title}</h2>
      </div>
      {rows.length === 0 ? (
        <p className="card-empty">No usage in this period.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th scope="col">{kind === "user" ? "Person" : "AI employee"}</th>
                <th scope="col" className="num col-tokens">
                  Input
                </th>
                <th scope="col" className="num col-tokens">
                  Output
                </th>
                <th scope="col" className="num">
                  Requests
                </th>
                <th scope="col" className="num">
                  Cost
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const name = kind === "user" ? (users[r.key]?.name ?? "Former member") : (agents[r.key]?.name ?? "Deleted AI employee");
                const share = total > 0 ? r.cost / total : 0;
                return (
                  <tr key={r.key}>
                    <td>
                      <span className="table-name">
                        <Avatar member={{ type: kind, id: r.key }} size={24} working={false} />
                        <span>{name}</span>
                      </span>
                    </td>
                    <td className="num col-tokens">{formatTokens(r.input)}</td>
                    <td className="num col-tokens">{formatTokens(r.output)}</td>
                    <td className="num">{r.requests.toLocaleString()}</td>
                    <td className="num">
                      <span className="cost-cell">
                        <span className="share" aria-hidden="true">
                          <span style={{ width: `${Math.max(2, share * 100)}%` }} />
                        </span>
                        {formatCost(r.cost)}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

export function UsageView() {
  const [preset, setPreset] = useState<Preset>("30d");
  const [rows, setRows] = useState<UsageRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const r = useMemo(() => range(preset), [preset]);

  useEffect(() => {
    let alive = true;
    setError(null);
    api
      .usage(r.from, r.to)
      .then((x) => alive && setRows(x))
      .catch((err) => alive && setError(errorMessage(err)));
    return () => {
      alive = false;
    };
  }, [r]);

  const byDay = useMemo(() => new Map(aggregate(rows ?? [], (x) => x.day.slice(0, 10)).map((a) => [a.key, a])), [rows]);
  const byUser = useMemo(() => aggregate(rows ?? [], (x) => x.userId), [rows]);
  const byAgent = useMemo(() => aggregate(rows ?? [], (x) => x.agentId), [rows]);
  const totals = useMemo(() => {
    const t = { cost: 0, tokens: 0, requests: 0 };
    for (const x of rows ?? []) {
      t.cost += x.costUsd;
      t.tokens += x.inputTokens + x.outputTokens + x.cacheReadTokens + x.cacheWriteTokens;
      t.requests += x.requests;
    }
    return t;
  }, [rows]);

  return (
    <div className="view">
      <ViewHeader title="Usage" />
      <div className="view-scroll">
        <div className="view-content">
          <div className="usage-bar">
            <div className="segmented" role="radiogroup" aria-label="Date range">
              {PRESETS.map((p) => (
                <button key={p.id} type="button" role="radio" aria-checked={preset === p.id} className="segment" onClick={() => setPreset(p.id)}>
                  {p.label}
                </button>
              ))}
            </div>
            <span className="help">
              {formatShortDay(`${r.from}T12:00:00`)} to {formatShortDay(`${r.to}T12:00:00`)}. Costs are estimates from public API prices.
            </span>
          </div>

          {error ? (
            <div className="notice notice-danger" role="alert">
              {error}
            </div>
          ) : null}

          <div className="stats">
            <div className="stat">
              <span className="stat-label">Estimated cost</span>
              <span className="stat-value">{rows ? formatCost(totals.cost) : "–"}</span>
            </div>
            <div className="stat">
              <span className="stat-label">Tokens</span>
              <span className="stat-value">{rows ? formatTokens(totals.tokens) : "–"}</span>
            </div>
            <div className="stat">
              <span className="stat-label">Model requests</span>
              <span className="stat-value">{rows ? totals.requests.toLocaleString() : "–"}</span>
            </div>
          </div>

          <section className="card">
            <div className="card-head">
              <h2 className="card-title">Estimated cost per day</h2>
            </div>
            <div className="card-body">{rows ? <CostChart days={r.days} byDay={byDay} /> : <div className="chart-skeleton" />}</div>
          </section>

          <div className="usage-grid">
            <BreakdownTable title="By person" rows={byUser} kind="user" total={totals.cost} />
            <BreakdownTable title="By AI employee" rows={byAgent} kind="agent" total={totals.cost} />
          </div>
        </div>
      </div>
    </div>
  );
}
