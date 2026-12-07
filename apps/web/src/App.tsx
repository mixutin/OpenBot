import { lazy, Suspense, useEffect } from "react";
import { Toasts } from "./components/Toasts";
import { LogoMark } from "./components/Logo";
import { parseRoute } from "./lib/router";
import { boot } from "./state/actions";
import { useStore } from "./state/store";
import { InviteScreen, LocalModeScreen, SetupScreen, SignInScreen } from "./views/Auth";
import { Workspace } from "./views/Workspace";

const DesktopWindow = lazy(() => import("./views/DesktopWindow"));

export function App() {
  const bootData = useStore((s) => s.boot);
  const me = useStore((s) => s.me);
  const path = useStore((s) => s.path);
  const route = parseRoute(path);

  useEffect(() => {
    void boot();
  }, []);

  let screen;
  if (!bootData) {
    screen = (
      <div className="splash" aria-busy="true" aria-label="Loading OpenBot">
        <LogoMark size={28} />
      </div>
    );
  } else if (route.name === "invite") {
    screen = <InviteScreen token={route.token} />;
  } else if (bootData.setupRequired) {
    screen = <SetupScreen />;
  } else if (!me) {
    screen = bootData.mode === "individual" ? <LocalModeScreen /> : <SignInScreen />;
  } else if (route.name === "desktop") {
    screen = (
      <Suspense fallback={null}>
        <DesktopWindow agentId={route.agentId} />
      </Suspense>
    );
  } else {
    screen = <Workspace />;
  }

  return (
    <>
      {screen}
      <Toasts />
    </>
  );
}
