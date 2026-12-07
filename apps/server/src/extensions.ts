/**
 * The modules that plug into the core server, in the order they load:
 * environments first (ctx.runtimes), then the agent runner (ctx.runner),
 * then phone calls and outside-chat bots, which both use the runner.
 *
 * Each module's index exports `register: ServerExtension`.
 */
import type { ServerExtension } from "./index.js";
import { register as registerRuntime } from "./runtime/index.js";
import { register as registerAgents } from "./agents/index.js";
import { register as registerPhone } from "./phone/index.js";
import { register as registerConnectors } from "./connectors/index.js";

export function defaultExtensions(): ServerExtension[] {
  return [registerRuntime, registerAgents, registerPhone, registerConnectors];
}
