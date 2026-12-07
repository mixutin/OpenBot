/**
 * Runtime module: agent environments (Docker containers or local folders),
 * the Claude Code executable resolver, the LLM proxy, sudo and the desktop
 * relay. Sets ctx.runtimes and ctx.features.docker.
 *
 * Starts without Docker, an API key or network access: Docker is looked for
 * in the background, and Claude Code is only located on the first local run.
 */
import type { ServerContext } from "../context.js";
import type { ServerExtension } from "../index.js";
import { setupLlm } from "../llm/index.js";
import type { ApprovalService } from "../agents/approvals.js";
import { ClaudeBinaryResolver } from "./claude-binary.js";
import { loadRuntimeSettings } from "./config.js";
import { desktopRoutes } from "./desktop.js";
import { DockerRuntime } from "./docker.js";
import { AgentGateway } from "./gateway.js";
import { LocalRuntime } from "./local.js";
import { Runtimes } from "./manager.js";
import { SudoStore, sudoRoutes, writeAskpassHelper } from "./sudo.js";

export { Runtimes } from "./manager.js";
export { runtimeInfo, errorInfo, RuntimeError, DOCKER_UNAVAILABLE } from "./info.js";
export { ClaudeBinaryResolver } from "./claude-binary.js";
export { SudoStore } from "./sudo.js";
export { DockerRuntime, containerName, volumeName } from "./docker.js";
export { LocalRuntime } from "./local.js";

declare module "../context.js" {
  interface ServerContext {
    /** The runtime module's concrete services (ctx.runtimes is the same manager). */
    runtime?: { manager: Runtimes; sudo: SudoStore; claude: ClaudeBinaryResolver };
  }
}

export const register: ServerExtension = (ctx, app) => {
  const log = ctx.log.child("runtime");
  const llm = setupLlm(ctx, app);
  const settings = loadRuntimeSettings(ctx.config);
  const sudo = new SudoStore(ctx, ctx.secrets.derive("openbot:sudo"));
  const claude = new ClaudeBinaryResolver({ dataDir: ctx.config.dataDir, log });
  const gateway = new AgentGateway((req, res, path) => llm.proxy.handle(req, res, path), log);

  const docker = new DockerRuntime({
    log,
    mode: ctx.config.mode,
    settings,
    tokens: llm.tokens,
    gateway,
    serverHost: ctx.config.host,
    serverPort: () => ctx.port,
    onAgentNetworks: (subnets) => ctx.proxyTrust.addAgentNetworks(subnets),
    desktopPassword: (agentId) => ctx.secrets.deriveKey(`openbot:desktop:${agentId}`, 24).toString("base64url"),
    onAvailability: (available) => {
      ctx.features.docker = available;
    },
  });

  let askpass: string | null = null;
  const local = new LocalRuntime({
    dataDir: ctx.config.dataDir,
    mode: ctx.config.mode,
    log,
    tokens: llm.tokens,
    resolver: claude,
    serverPort: () => ctx.port,
    sudoAvailable: (userId) => ctx.config.mode === "individual" && sudo.status(userId).set,
    askpassPath: () => (askpass ??= writeAskpassHelper(ctx.config.dataDir)),
  });

  const manager = new Runtimes(docker, local, log, () => [ctx.settings.anthropicApiKey()]);
  ctx.runtimes = manager;
  ctx.runtime = { manager, sudo, claude };

  sudoRoutes(app, ctx, {
    store: sudo,
    tokens: llm.tokens,
    log: ctx.log.child("sudo"),
    approvals: () => (ctx as ServerContext & { approvals?: Pick<ApprovalService, "request"> }).approvals,
  });
  desktopRoutes(app, ctx, { log, target: (agent) => manager.desktopTarget(agent) });

  // Look for Docker in the background; ctx.features.docker follows.
  void docker.detect(true).catch((err: Error) => log.debug(`Docker detection failed: ${err.message}`));
  ctx.onClose(() => manager.close());
};
