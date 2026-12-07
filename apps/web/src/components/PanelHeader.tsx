import type { ReactNode } from "react";
import { openPanel } from "../state/store";
import { Icon } from "./Icon";

export function PanelHeader({ title, sub, actions }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="panel-header">
      <div className="panel-title-wrap">
        <h2 className="panel-title">{title}</h2>
        {sub ? <span className="panel-sub">{sub}</span> : null}
      </div>
      {actions}
      <button type="button" className="icon-btn" onClick={() => openPanel(null)} aria-label="Close panel">
        <Icon name="x" />
      </button>
    </header>
  );
}
