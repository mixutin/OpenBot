/** Helpers for the RuntimeInfo shape the API and realtime events carry. */
import type { RuntimeInfo, RuntimeKind } from "@openbot/shared";

export const DOCKER_UNAVAILABLE =
  "Docker isn't running, so this AI employee's container can't start. Start Docker (or install Docker Desktop), or switch it to a local folder environment.";

export function runtimeInfo(kind: RuntimeKind, state: RuntimeInfo["state"], opts: { desktop?: boolean; detail?: string } = {}): RuntimeInfo {
  const info: RuntimeInfo = { kind, state, desktop: state === "running" && Boolean(opts.desktop) };
  if (opts.detail) info.detail = opts.detail;
  return info;
}

export function errorInfo(kind: RuntimeKind, detail: string): RuntimeInfo {
  return runtimeInfo(kind, "error", { detail });
}

/** An error whose message is meant for people (shown in chat and the agent panel). */
export class RuntimeError extends Error {
  override name = "RuntimeError";
  constructor(
    message: string,
    readonly code = "runtime_error",
  ) {
    super(message);
  }
}
