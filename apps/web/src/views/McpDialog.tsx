import { useEffect, useState } from "react";
import type { McpServer, McpServerInput, McpTransport } from "@openbot/shared";
import { api, errorMessage } from "../api/client";
import { Dialog } from "../components/Dialog";
import { Field } from "../components/Field";
import { Icon } from "../components/Icon";
import { closeDialog, toast } from "../state/store";
import { mcpChanged } from "./AgentPanel";

interface Pair {
  key: string;
  value: string;
  /** Saved on the server: the value is write-only and not shown. */
  saved: boolean;
  removed?: boolean;
}

function PairEditor({ label, help, pairs, setPairs, keyPlaceholder }: { label: string; help: string; pairs: Pair[]; setPairs: (p: Pair[]) => void; keyPlaceholder: string }) {
  const update = (i: number, patch: Partial<Pair>) => setPairs(pairs.map((p, j) => (j === i ? { ...p, ...patch } : p)));
  return (
    <div className="field">
      <span className="label">{label}</span>
      <p className="help">{help}</p>
      <div className="pairs">
        {pairs.map((p, i) =>
          p.removed ? null : (
            <div className="pair" key={i}>
              <input
                className="input pair-key"
                aria-label={`${label} name`}
                placeholder={keyPlaceholder}
                value={p.key}
                readOnly={p.saved}
                spellCheck={false}
                onChange={(e) => update(i, { key: e.target.value })}
              />
              <input
                className="input pair-value"
                aria-label={`${label} value for ${p.key || "new entry"}`}
                type="password"
                autoComplete="off"
                placeholder={p.saved ? "Saved. Type to replace" : "Value"}
                value={p.value}
                onChange={(e) => update(i, { value: e.target.value })}
              />
              <button
                type="button"
                className="icon-btn icon-btn-sm"
                aria-label={`Remove ${p.key || "entry"}`}
                onClick={() => (p.saved ? update(i, { removed: true }) : setPairs(pairs.filter((_, j) => j !== i)))}
              >
                <Icon name="x" size={16} />
              </button>
            </div>
          ),
        )}
      </div>
      <button type="button" className="btn btn-sm btn-ghost pairs-add" onClick={() => setPairs([...pairs, { key: "", value: "", saved: false }])}>
        <Icon name="plus" size={16} />
        Add
      </button>
    </div>
  );
}

function toRecord(pairs: Pair[], editing: boolean): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const p of pairs) {
    const k = p.key.trim();
    if (!k) continue;
    if (p.removed) out[k] = "";
    else if (p.value) out[k] = p.value;
  }
  return Object.keys(out).length || !editing ? out : undefined;
}

export function McpDialog({ agentId, mcpId }: { agentId: string; mcpId?: string }) {
  const [existing, setExisting] = useState<McpServer | null>(null);
  const [loading, setLoading] = useState(!!mcpId);
  const [name, setName] = useState("");
  const [transport, setTransport] = useState<McpTransport>("stdio");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [url, setUrl] = useState("");
  const [env, setEnv] = useState<Pair[]>([]);
  const [headers, setHeaders] = useState<Pair[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!mcpId) return;
    api
      .mcpServers(agentId)
      .then((list) => {
        const s = list.find((x) => x.id === mcpId);
        if (!s) throw new Error("This connection no longer exists.");
        setExisting(s);
        setName(s.name);
        setTransport(s.transport);
        setCommand(s.command ?? "");
        setArgs((s.args ?? []).join("\n"));
        setUrl(s.url ?? "");
        setEnv(s.envKeys.map((key) => ({ key, value: "", saved: true })));
        setHeaders(s.headerKeys.map((key) => ({ key, value: "", saved: true })));
      })
      .catch((err) => setError(errorMessage(err)))
      .finally(() => setLoading(false));
  }, [agentId, mcpId]);

  const submit = async () => {
    setError(null);
    if (!name.trim()) return setError("Give the connection a name, for example github.");
    if (transport === "stdio" && !command.trim()) return setError("Enter the command that starts the MCP server.");
    if (transport !== "stdio") {
      try {
        const u = new URL(url.trim());
        if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error();
      } catch {
        return setError("Enter a full URL that starts with https://.");
      }
    }
    const editing = !!existing;
    const input: McpServerInput =
      transport === "stdio"
        ? {
            name: name.trim(),
            transport,
            command: command.trim(),
            args: args
              .split("\n")
              .map((a) => a.trim())
              .filter(Boolean),
            env: toRecord(env, editing),
          }
        : { name: name.trim(), transport, url: url.trim(), headers: toRecord(headers, editing) };
    setBusy(true);
    try {
      if (existing) await api.updateMcp(agentId, existing.id, input);
      else await api.createMcp(agentId, input);
      mcpChanged.dispatchEvent(new Event("change"));
      toast(existing ? `Saved ${input.name}.` : `Connected ${input.name}. The AI employee can use its tools from its next task.`, "success");
      closeDialog();
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <Dialog
      title={mcpId ? "Edit tool connection" : "Add a tool connection"}
      subtitle="Connect an MCP server to give this AI employee more tools. Secrets are stored encrypted and never shown again."
      onClose={closeDialog}
      onSubmit={submit}
      footer={
        <>
          <button type="button" className="btn btn-ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy || loading}>
            {busy ? <span className="spinner" /> : null}
            {mcpId ? "Save" : "Add connection"}
          </button>
        </>
      }
    >
      {loading ? (
        <p className="help">Loading</p>
      ) : (
        <>
          <Field label="Name" help="Short and lowercase works best, for example github or postgres.">
            {(p) => <input {...p} data-autofocus className="input" value={name} onChange={(e) => setName(e.target.value)} spellCheck={false} />}
          </Field>
          <div className="field">
            <span className="label" id="transport-label">
              Type
            </span>
            <div className="segmented" role="radiogroup" aria-labelledby="transport-label">
              {(
                [
                  ["stdio", "Command"],
                  ["http", "HTTP"],
                  ["sse", "SSE"],
                ] as const
              ).map(([v, l]) => (
                <button key={v} type="button" role="radio" aria-checked={transport === v} className="segment" onClick={() => setTransport(v)}>
                  {l}
                </button>
              ))}
            </div>
            <p className="help">
              {transport === "stdio"
                ? "Runs a program inside the AI employee's environment and talks to it over standard input and output."
                : transport === "http"
                  ? "Connects to a remote MCP server over streamable HTTP."
                  : "Connects to a remote MCP server that uses server-sent events (older servers)."}
            </p>
          </div>
          {transport === "stdio" ? (
            <>
              <Field label="Command">
                {(p) => <input {...p} className="input" value={command} placeholder="npx" onChange={(e) => setCommand(e.target.value)} spellCheck={false} />}
              </Field>
              <Field label="Arguments" note="one per line">
                {(p) => (
                  <textarea
                    {...p}
                    className="textarea"
                    rows={3}
                    style={{ minHeight: 76 }}
                    value={args}
                    placeholder={"-y\n@modelcontextprotocol/server-github"}
                    onChange={(e) => setArgs(e.target.value)}
                    spellCheck={false}
                  />
                )}
              </Field>
              <PairEditor label="Environment variables" help="For API keys and tokens the server needs." pairs={env} setPairs={setEnv} keyPlaceholder="GITHUB_TOKEN" />
            </>
          ) : (
            <>
              <Field label="URL">
                {(p) => <input {...p} className="input" type="url" value={url} placeholder="https://mcp.example.com/mcp" onChange={(e) => setUrl(e.target.value)} spellCheck={false} />}
              </Field>
              <PairEditor label="Headers" help="For example an Authorization header with a token." pairs={headers} setPairs={setHeaders} keyPlaceholder="Authorization" />
            </>
          )}
        </>
      )}
      {error ? (
        <div className="notice notice-danger" role="alert" style={{ marginTop: 16 }}>
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}
