import { useState } from "react";
import {
  DEFAULT_MODEL,
  EFFORT_LEVELS,
  MODEL_CHOICES,
  toHandle,
  type AgentCapabilities,
  type AgentInput,
  type AgentVisibility,
  type EffortLevel,
  type RuntimeKind,
} from "@openbot/shared";
import { api, errorMessage } from "../api/client";
import { AVATAR_COLORS, AvatarFace } from "../components/Avatar";
import { Dialog } from "../components/Dialog";
import { Choice, Field, ToggleRow } from "../components/Field";
import { Icon } from "../components/Icon";
import { navigate } from "../lib/router";
import { openConversationWith, upsertAgent } from "../state/actions";
import { closeDialog, getState, openDialog, openPanel, toast, useStore } from "../state/store";

const EFFORT_LABEL: Record<EffortLevel, string> = {
  low: "Low: quick answers",
  medium: "Medium",
  high: "High: thinks things through",
  xhigh: "Extra high",
  max: "Max: slowest, most thorough",
};

const PLACEHOLDER = `Describe the job and how to do it well. For example:

You handle customer support for Northwind's booking app. Answer in the customer's language, keep replies short and friendly, and link to help articles when one fits. If a refund is over 200 EUR, ask @maria before promising anything.`;

export function AgentDialog({ agentId }: { agentId?: string }) {
  const existing = useStore((s) => (agentId ? s.agents[agentId] : undefined));
  const features = useStore((s) => s.boot?.features);
  const mode = useStore((s) => s.boot?.mode);
  const dockerAvailable = features?.docker ?? false;
  const editing = !!existing;

  const [name, setName] = useState(existing?.name ?? "");
  const [handle, setHandle] = useState(existing?.handle ?? "");
  const [handleTouched, setHandleTouched] = useState(editing);
  const [title, setTitle] = useState(existing?.title ?? "");
  const [color, setColor] = useState(existing?.avatarColor ?? AVATAR_COLORS[Object.keys(getState().agents).length % AVATAR_COLORS.length]!);
  const [instructions, setInstructions] = useState(existing?.instructions ?? "");
  const [model, setModel] = useState(existing?.model ?? DEFAULT_MODEL);
  const [effort, setEffort] = useState<EffortLevel>(existing?.effort ?? "high");
  const [runtime, setRuntime] = useState<RuntimeKind>(existing?.runtime ?? (dockerAvailable ? "docker" : "local"));
  const [caps, setCaps] = useState<AgentCapabilities>(
    existing?.capabilities ?? { desktop: dockerAvailable, web: true, shell: true, phone: false },
  );
  const [visibility, setVisibility] = useState<AgentVisibility>(existing?.visibility ?? (mode === "individual" ? "private" : "workspace"));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);

  const individual = mode === "individual";
  const fullAccess = individual && runtime === "local" && !!caps.fullAccess;
  const effectiveHandle = handleTouched ? handle : name.trim() ? toHandle(name) : "";
  const setCap = (k: keyof AgentCapabilities, v: boolean) => setCaps((c) => ({ ...c, [k]: v }));

  const submit = async () => {
    if (!name.trim()) {
      setNameError("Give your AI employee a name.");
      return;
    }
    setBusy(true);
    setError(null);
    const input: AgentInput = {
      name: name.trim(),
      handle: effectiveHandle || undefined,
      title: title.trim(),
      avatarColor: color,
      instructions: instructions.trim(),
      model,
      effort,
      runtime,
      capabilities: {
        ...caps,
        desktop: runtime === "docker" && caps.desktop,
        ...(individual ? { fullAccess, sudo: fullAccess && !!caps.sudo } : {}),
      },
      visibility,
    };
    try {
      const a = existing ? await api.updateAgent(existing.id, input) : await api.createAgent(input);
      upsertAgent(a);
      closeDialog();
      if (!existing) {
        toast(`${a.name} is ready. Say hello.`, "success");
        await openConversationWith([{ type: "agent", id: a.id }]);
        openPanel({ kind: "agent", agentId: a.id });
      }
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  const remove = () => {
    if (!existing) return;
    openDialog({
      kind: "confirm",
      title: `Delete ${existing.name}?`,
      body:
        existing.runtime === "docker"
          ? "This deletes the AI employee, its container and its files. Its past messages stay in conversations."
          : "This deletes the AI employee and its folder on this computer. Its past messages stay in conversations.",
      confirmLabel: "Delete AI employee",
      danger: true,
      onConfirm: async () => {
        try {
          await api.deleteAgent(existing.id);
          openPanel(null);
          navigate("/", { replace: true });
        } catch (err) {
          toast(`Could not delete ${existing.name}: ${errorMessage(err)}`, "error");
        }
      },
    });
  };

  return (
    <Dialog
      title={editing ? `Edit ${existing!.name}` : "New AI employee"}
      subtitle={editing ? undefined : "An AI teammate powered by Claude, with its own environment to work in."}
      onClose={closeDialog}
      wide
      onSubmit={submit}
      footer={
        <>
          {editing ? (
            <button type="button" className="btn btn-danger dialog-foot-start" onClick={remove}>
              Delete
            </button>
          ) : null}
          <button type="button" className="btn btn-ghost" onClick={closeDialog}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? <span className="spinner" /> : null}
            {editing ? "Save changes" : "Create AI employee"}
          </button>
        </>
      }
    >
      <div className="dialog-section">
        <div className="agent-identity">
          <AvatarFace name={name || "AI"} color={color} kind="agent" size={56} />
          <div className="agent-identity-fields">
            <div className="field-row">
              <Field label="Name" error={nameError}>
                {(p) => (
                  <input
                    {...p}
                    data-autofocus
                    className="input"
                    value={name}
                    placeholder="Ada"
                    maxLength={60}
                    onChange={(e) => {
                      setName(e.target.value);
                      setNameError(null);
                    }}
                  />
                )}
              </Field>
              <Field label="Job title">
                {(p) => <input {...p} className="input" value={title} placeholder="Research analyst" maxLength={80} onChange={(e) => setTitle(e.target.value)} />}
              </Field>
            </div>
            <Field label="Mention handle" help={`People mention it as @${effectiveHandle || "handle"}.`}>
              {(p) => (
                <input
                  {...p}
                  className="input"
                  value={effectiveHandle}
                  onChange={(e) => {
                    setHandleTouched(true);
                    setHandle(e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, ""));
                  }}
                  maxLength={32}
                  spellCheck={false}
                />
              )}
            </Field>
          </div>
        </div>
        <div className="field" style={{ marginTop: 16 }}>
          <span className="label" id="color-label">
            Color
          </span>
          <div className="swatches" role="radiogroup" aria-labelledby="color-label">
            {AVATAR_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={c === color}
                aria-label={c}
                className="swatch"
                style={{ background: c }}
                onClick={() => setColor(c)}
              />
            ))}
          </div>
        </div>
      </div>

      <div className="dialog-section">
        <Field label="Instructions and personality" help="Written in plain language. The AI employee follows these in every conversation.">
          {(p) => (
            <textarea {...p} className="textarea" rows={6} value={instructions} placeholder={PLACEHOLDER} onChange={(e) => setInstructions(e.target.value)} />
          )}
        </Field>
        <div className="field-row" style={{ marginTop: 16 }}>
          <Field label="Model" help={MODEL_CHOICES.find((m) => m.id === model)?.note}>
            {(p) => (
              <select {...p} className="select" value={model} onChange={(e) => setModel(e.target.value)}>
                {MODEL_CHOICES.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
                {!MODEL_CHOICES.some((m) => m.id === model) ? <option value={model}>{model}</option> : null}
              </select>
            )}
          </Field>
          <Field label="Effort" help="More effort means better work on hard tasks, at more time and cost.">
            {(p) => (
              <select {...p} className="select" value={effort} onChange={(e) => setEffort(e.target.value as EffortLevel)}>
                {EFFORT_LEVELS.map((l) => (
                  <option key={l} value={l}>
                    {EFFORT_LABEL[l]}
                  </option>
                ))}
              </select>
            )}
          </Field>
        </div>
      </div>

      <div className="dialog-section">
        <p className="dialog-section-title">Where it works</p>
        <p className="dialog-section-sub">Each AI employee has its own place to keep files and run tools.</p>
        <Choice
          label="Environment"
          value={runtime}
          onChange={setRuntime}
          options={[
            {
              value: "docker",
              title: "Isolated container with desktop",
              body: dockerAvailable
                ? "Its own Linux computer with a browser you can watch live. Nothing on the host changes. Recommended."
                : "Not available: Docker is not running on the server. Install or start Docker, then restart OpenBot.",
              disabled: !dockerAvailable,
            },
            {
              value: "local",
              title: fullAccess ? "This computer, full access" : "This computer, sandboxed folder",
              body: fullAccess
                ? "Runs on this computer as you, without a sandbox. No desktop."
                : "Works in its own folder on the machine running OpenBot. Anything outside that folder asks you first. No desktop.",
            },
          ]}
        />
        {individual ? (
          <div className="full-access">
            <ToggleRow
              icon="alert"
              title="Full access to this computer"
              body={
                runtime === "local"
                  ? "Drops the sandbox: it can read, change and delete anything your user account can."
                  : "Only for AI employees that work on this computer."
              }
              checked={fullAccess}
              disabled={runtime !== "local"}
              onChange={(v) => setCaps((c) => ({ ...c, fullAccess: v, sudo: v ? c.sudo : false }))}
            />
            {fullAccess ? (
              <div className="notice notice-danger" role="note">
                <Icon name="alert" size={18} />
                <span>
                  {name.trim() || "This AI employee"} can open, change and delete your files, use your signed-in apps and run any program as you, without asking.
                  Mistakes can't be undone. Turn this on only for work you'd trust a person with at your keyboard.
                </span>
              </div>
            ) : null}
            <ToggleRow
              icon="shield"
              title="Can use sudo"
              body={
                fullAccess
                  ? "Runs commands as administrator with the sudo password saved in your profile. You choose there whether each use needs your approval."
                  : "Needs full access to this computer."
              }
              checked={fullAccess && !!caps.sudo}
              disabled={!fullAccess}
              onChange={(v) => setCap("sudo", v)}
            />
          </div>
        ) : null}
      </div>

      <div className="dialog-section">
        <p className="dialog-section-title">What it can do</p>
        <ToggleRow
          icon="monitor"
          title="Desktop and browser"
          body={runtime === "docker" ? "Sees and controls a full desktop: clicks, types, fills in forms." : "Needs the isolated container environment."}
          checked={runtime === "docker" && caps.desktop}
          disabled={runtime !== "docker"}
          onChange={(v) => setCap("desktop", v)}
        />
        <ToggleRow icon="globe" title="Web search" body="Searches the web and reads pages to answer with current information." checked={caps.web} onChange={(v) => setCap("web", v)} />
        <ToggleRow icon="terminal" title="Shell and files" body="Runs commands and edits files inside its own environment." checked={caps.shell} onChange={(v) => setCap("shell", v)} />
        <ToggleRow
          icon="phone"
          title="Phone calls"
          body={features?.phone ? "Can call workspace members who added a phone number." : "Set up a phone provider in workspace settings first."}
          checked={caps.phone}
          disabled={!features?.phone && !caps.phone}
          onChange={(v) => setCap("phone", v)}
        />
      </div>

      {mode !== "individual" ? (
        <div className="dialog-section">
          <p className="dialog-section-title">Who can use it</p>
          <Choice
            label="Visibility"
            value={visibility}
            onChange={setVisibility}
            options={[
              { value: "workspace", title: "Everyone in the workspace", body: "Anyone can message it and add it to channels." },
              { value: "private", title: "Only you", body: "Others do not see it. You can share it later." },
            ]}
          />
        </div>
      ) : null}

      {error ? (
        <div className="notice notice-danger" role="alert" style={{ marginTop: 16 }}>
          {error}
        </div>
      ) : null}
    </Dialog>
  );
}
