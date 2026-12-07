import { useState, type KeyboardEvent } from "react";
import type { ConnectorPlatform } from "@openbot/shared";
import { checkId, idPlaceholder, splitIds, type IdKind } from "../lib/connectors";
import { Icon } from "./Icon";

/**
 * Chip input for platform IDs. Accepts one ID at a time or many pasted at once
 * (commas, spaces or new lines). Invalid IDs stay as red chips so they can be
 * fixed or removed; duplicates are dropped.
 */
export function IdListInput({
  id,
  platform,
  kind,
  value,
  onChange,
  describedBy,
  invalid,
}: {
  id: string;
  platform: ConnectorPlatform;
  kind: IdKind;
  value: string[];
  onChange: (ids: string[]) => void;
  describedBy?: string;
  invalid?: boolean;
}) {
  const [text, setText] = useState("");

  const add = (raw: string) => {
    const pieces = splitIds(raw);
    if (!pieces.length) return;
    const next = [...value];
    for (const p of pieces) {
      const { value: v, valid } = checkId(platform, kind, p);
      const out = valid ? v : p;
      if (!next.includes(out)) next.push(out);
    }
    onChange(next);
    setText("");
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    // Tab is left alone so focus moves on; onBlur adds what was typed.
    if (e.key === "Enter" || e.key === "," || e.key === " ") {
      if (!text.trim()) {
        if (e.key === "Enter") e.preventDefault();
        return;
      }
      e.preventDefault();
      add(text);
    } else if (e.key === "Backspace" && !text && value.length) {
      e.preventDefault();
      const last = value[value.length - 1]!;
      onChange(value.slice(0, -1));
      setText(last);
    }
  };

  return (
    <div className={`picker-box idlist${invalid ? " is-invalid" : ""}`} onClick={() => document.getElementById(id)?.focus()}>
      {value.map((v) => {
        const ok = checkId(platform, kind, v).valid;
        return (
          <span key={v} className={`chip idlist-chip${ok ? "" : " is-invalid"}`} title={ok ? undefined : "Not a valid ID"}>
            {ok ? null : <Icon name="alert" size={14} />}
            <span className="idlist-value">{v}</span>
            <button
              type="button"
              className="chip-x"
              aria-label={`Remove ${v}`}
              onClick={(e) => {
                e.stopPropagation();
                onChange(value.filter((x) => x !== v));
              }}
            >
              <Icon name="x" size={14} />
            </button>
          </span>
        );
      })}
      <input
        id={id}
        className="picker-input idlist-input"
        value={text}
        inputMode={platform === "discord" || (platform === "telegram" && kind === "user") ? "numeric" : "text"}
        autoComplete="off"
        spellCheck={false}
        placeholder={value.length ? "Add another" : `Paste IDs, like ${idPlaceholder(platform, kind)}`}
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        onChange={(e) => {
          const v = e.target.value;
          if (/[\s,;]/.test(v)) add(v);
          else setText(v);
        }}
        onKeyDown={onKeyDown}
        onPaste={(e) => {
          const pasted = e.clipboardData.getData("text");
          if (!pasted) return;
          e.preventDefault();
          add(text + pasted);
        }}
        onBlur={() => add(text)}
      />
    </div>
  );
}
