import { useId, type ReactNode } from "react";
import type { IconName } from "./Icon";
import { Icon } from "./Icon";

export function Field({
  label,
  note,
  help,
  error,
  children,
}: {
  label: string;
  note?: string;
  help?: ReactNode;
  error?: string | null;
  children: (props: { id: string; "aria-describedby"?: string; "aria-invalid"?: boolean }) => ReactNode;
}) {
  const id = useId();
  const helpId = `${id}-help`;
  const errId = `${id}-err`;
  const describedBy = [help ? helpId : null, error ? errId : null].filter(Boolean).join(" ") || undefined;
  return (
    <div className="field">
      <label className="label" htmlFor={id}>
        {label}
        {note ? <span className="label-note"> {note}</span> : null}
      </label>
      {children({ id, "aria-describedby": describedBy, "aria-invalid": error ? true : undefined })}
      {help ? (
        <p className="help" id={helpId}>
          {help}
        </p>
      ) : null}
      {error ? (
        <p className="field-error" id={errId} role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  label,
  disabled,
  id,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  disabled?: boolean;
  id?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  );
}

export function ToggleRow({
  icon,
  title,
  body,
  checked,
  onChange,
  disabled,
}: {
  icon: IconName;
  title: string;
  body: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="toggle-row">
      <Icon name={icon} size={18} className="toggle-row-icon" />
      <div className="toggle-row-text">
        <div className="choice-title">{title}</div>
        <div className="choice-body">{body}</div>
      </div>
      <Switch checked={checked} onChange={onChange} label={title} disabled={disabled} />
    </div>
  );
}

export function Choice<T extends string>({
  value,
  onChange,
  options,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  label: string;
  options: { value: T; title: string; body: ReactNode; disabled?: boolean }[];
}) {
  const onKeyDown = (e: React.KeyboardEvent, i: number) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const enabled = options.filter((o) => !o.disabled);
    const cur = enabled.findIndex((o) => o.value === options[i]!.value);
    const next = enabled[(cur + (e.key === "ArrowDown" ? 1 : -1) + enabled.length) % enabled.length];
    if (!next) return;
    onChange(next.value);
    // Move focus with the selection (roving tabindex), or it stays on a radio that is no longer tabbable.
    const radios = (e.currentTarget as HTMLElement).parentElement?.querySelectorAll<HTMLElement>("[role=radio]");
    radios?.[options.indexOf(next)]?.focus();
  };
  return (
    <div className="choice-group" role="radiogroup" aria-label={label}>
      {options.map((o, i) => (
        <div
          key={o.value}
          role="radio"
          tabIndex={o.value === value ? 0 : -1}
          aria-checked={o.value === value}
          aria-disabled={o.disabled || undefined}
          className="choice"
          onClick={() => !o.disabled && onChange(o.value)}
          onKeyDown={(e) => {
            if ((e.key === " " || e.key === "Enter") && !o.disabled) {
              e.preventDefault();
              onChange(o.value);
            }
            onKeyDown(e, i);
          }}
        >
          <span className="choice-mark" />
          <span>
            <span className="choice-title">{o.title}</span>
            <span className="choice-body" style={{ display: "block" }}>
              {o.body}
            </span>
          </span>
        </div>
      ))}
    </div>
  );
}
