import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon, type IconName } from "./Icon";

export interface MenuItem {
  label: string;
  icon?: IconName;
  onSelect: () => void;
  danger?: boolean;
  hidden?: boolean;
}

export type MenuEntry = MenuItem | "separator" | { label: string; heading: true };

/** A button that opens a menu. Arrow keys move, Enter selects, Esc closes. */
export function MenuButton({
  label,
  items,
  children,
  className = "icon-btn",
  align = "start",
}: {
  label: string;
  items: MenuEntry[];
  children: ReactNode;
  className?: string;
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={className}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        {children}
      </button>
      {open && btn.current ? (
        <Menu anchor={btn.current} items={items} align={align} onClose={() => setOpen(false)} label={label} />
      ) : null}
    </>
  );
}

export function Menu({
  anchor,
  items,
  onClose,
  align,
  label,
}: {
  anchor: HTMLElement;
  items: MenuEntry[];
  onClose: () => void;
  align: "start" | "end";
  label: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  useLayoutEffect(() => {
    const r = anchor.getBoundingClientRect();
    const el = ref.current;
    const w = el?.offsetWidth ?? 220;
    const h = el?.offsetHeight ?? 200;
    let left = align === "end" ? r.right - w : r.left;
    left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
    let top = r.bottom + 4;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
    setPos({ top, left });
  }, [anchor, align]);

  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node) && !anchor.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
        anchor.focus();
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [anchor, onClose]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const els = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const i = els.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      els[(i + 1) % els.length]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      els[(i - 1 + els.length) % els.length]?.focus();
    } else if (e.key === "Home") {
      e.preventDefault();
      els[0]?.focus();
    } else if (e.key === "End") {
      e.preventDefault();
      els[els.length - 1]?.focus();
    } else if (e.key === "Tab") {
      onClose();
    }
  };

  return createPortal(
    <div
      ref={ref}
      className="menu"
      role="menu"
      aria-label={label}
      style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden", top: 0, left: 0 }}
      onKeyDown={onKeyDown}
    >
      {items.map((it, i) => {
        if (it === "separator") return <div key={i} className="menu-sep" role="separator" />;
        if ("heading" in it) {
          return (
            <div key={i} className="menu-label">
              {it.label}
            </div>
          );
        }
        if (it.hidden) return null;
        return (
          <button
            key={i}
            type="button"
            role="menuitem"
            tabIndex={-1}
            className={`menu-item${it.danger ? " menu-item-danger" : ""}`}
            onClick={() => {
              onClose();
              it.onSelect();
            }}
          >
            {it.icon ? <Icon name={it.icon} size={18} /> : null}
            <span>{it.label}</span>
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
