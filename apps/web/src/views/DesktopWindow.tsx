import { useEffect } from "react";
import { useStore } from "../state/store";
import { DesktopView } from "./DesktopView";

/** Pop-out window that shows only an agent's desktop. */
export default function DesktopWindow({ agentId }: { agentId: string }) {
  const name = useStore((s) => s.agents[agentId]?.name);
  useEffect(() => {
    document.title = name ? `${name}'s desktop - OpenBot` : "Desktop - OpenBot";
  }, [name]);
  return (
    <div className="desktop-window">
      <header className="desktop-window-head">
        <h1>{name ? `${name}'s desktop` : "Desktop"}</h1>
      </header>
      <DesktopView agentId={agentId} standalone />
    </div>
  );
}
