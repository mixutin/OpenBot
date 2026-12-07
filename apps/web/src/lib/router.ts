import { getState, setState } from "../state/store";

export type Route =
  | { name: "home" }
  | { name: "channel"; channelId: string }
  | { name: "settings" }
  | { name: "usage" }
  | { name: "people" }
  | { name: "invite"; token: string }
  | { name: "desktop"; agentId: string };

export function parseRoute(path: string): Route {
  const parts = path.split("/").filter(Boolean).map(decodeURIComponent);
  const [a, b] = parts;
  if (a === "c" && b) return { name: "channel", channelId: b };
  if (a === "invite" && b) return { name: "invite", token: b };
  if (a === "desktop" && b) return { name: "desktop", agentId: b };
  if (a === "settings") return { name: "settings" };
  if (a === "usage") return { name: "usage" };
  if (a === "people") return { name: "people" };
  return { name: "home" };
}

export function navigate(path: string, opts: { replace?: boolean } = {}): void {
  if (path === getState().path) {
    setState({ drawerOpen: false });
    return;
  }
  if (opts.replace) history.replaceState(null, "", path);
  else history.pushState(null, "", path);
  setState({ path, drawerOpen: false });
}

export function channelPath(id: string): string {
  return `/c/${encodeURIComponent(id)}`;
}

if (typeof window !== "undefined") {
  window.addEventListener("popstate", () => setState({ path: location.pathname }));
}
