import type { ReactNode } from "react";
import { DrawerButton } from "../views/Workspace";

export function ViewHeader({ title, actions }: { title: string; actions?: ReactNode }) {
  return (
    <header className="conv-header">
      <DrawerButton />
      <div className="conv-title-wrap">
        <div className="conv-title">
          <h1 className="conv-name">{title}</h1>
        </div>
      </div>
      {actions ? <div className="conv-actions">{actions}</div> : null}
    </header>
  );
}
