import { PanelHeader } from "../components/PanelHeader";
import { useStore } from "../state/store";
import { DesktopView } from "./DesktopView";

export default function DesktopPanel({ agentId }: { agentId: string }) {
  const name = useStore((s) => s.agents[agentId]?.name);
  return (
    <div className="panel-inner">
      <PanelHeader title="Desktop" sub={name} />
      <DesktopView agentId={agentId} />
    </div>
  );
}
