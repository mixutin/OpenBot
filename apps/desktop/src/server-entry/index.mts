/**
 * Entry of the utilityProcess that runs the OpenBot server in individual mode.
 * Loaded with utilityProcess.fork() by src/main/local-server.ts; talks to it over
 * process.parentPort (protocol documented there).
 */

import { pathToFileURL } from "node:url";

/** What the desktop app sends (see src/main/local-server.ts). */
interface DesktopServerOptions {
  mode: "individual";
  host: string;
  port: number;
  dataDir: string;
  webDir: string;
  launchToken: string;
}

/** Subset of @openbot/server's StartServerOptions used here (apps/server/src/index.ts). */
interface StartServerOptions {
  config: { mode: "individual"; host: string; port: number; dataDir: string; webDir: string };
  launchToken: string;
}

type StartServer = (options: StartServerOptions) => Promise<unknown>;

type Incoming = { type: "start"; options: DesktopServerOptions; serverModule?: string } | { type: "stop" };

const port = process.parentPort;
let running: unknown;
let stopping = false;

function send(msg: Record<string, unknown>): void {
  try {
    port.postMessage(msg);
  } catch {
    /* parent went away */
  }
}

function errorInfo(err: unknown): { message: string; code?: string; stack?: string } {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return { message: err.message, ...(code ? { code } : {}), ...(err.stack ? { stack: err.stack } : {}) };
  }
  return { message: String(err) };
}

/** Accepts the shapes startServer may resolve with: { port }, { url }, a Fastify instance, or a Node server. */
function portOf(value: unknown): number | undefined {
  const v = value as Record<string, unknown> | null | undefined;
  if (!v || typeof v !== "object") return undefined;
  if (typeof v.port === "number" && v.port > 0) return v.port;
  for (const key of ["url", "origin", "address"]) {
    const s = v[key];
    if (typeof s === "string") {
      try {
        const p = Number(new URL(s).port);
        if (p > 0) return p;
      } catch {
        /* not a URL */
      }
    }
  }
  for (const key of ["server", "app", "fastify", "http"]) {
    const inner = v[key] as { address?: () => unknown } | undefined;
    if (inner && typeof inner === "object") {
      const p = portOf(inner);
      if (p) return p;
    }
  }
  if (typeof (v as { address?: unknown }).address === "function") {
    const addr = (v as { address: () => unknown }).address();
    if (addr && typeof addr === "object" && typeof (addr as { port?: unknown }).port === "number") {
      return (addr as { port: number }).port;
    }
  }
  return undefined;
}

async function closeServer(value: unknown): Promise<void> {
  const v = value as Record<string, unknown> | null | undefined;
  if (!v || typeof v !== "object") return;
  for (const key of ["close", "stop", "shutdown"]) {
    const fn = v[key];
    if (typeof fn === "function") {
      await (fn as () => unknown).call(v);
      return;
    }
  }
}

async function loadStartServer(override?: string): Promise<StartServer> {
  // A variable specifier keeps TypeScript from requiring the server's build output
  // at type-check time; at runtime this resolves to node_modules/@openbot/server.
  const specifier = override ? pathToFileURL(override).href : "@openbot/server";
  const mod = (await import(specifier)) as { startServer?: StartServer; default?: { startServer?: StartServer } };
  const fn = mod.startServer ?? mod.default?.startServer;
  if (typeof fn !== "function") throw new Error("@openbot/server does not export startServer().");
  return fn;
}

async function start(options: DesktopServerOptions, serverModule?: string): Promise<void> {
  const startServer = await loadStartServer(serverModule);
  const run = (port: number) =>
    startServer({
      config: { mode: options.mode, host: options.host, port, dataDir: options.dataDir, webDir: options.webDir },
      launchToken: options.launchToken,
    });
  try {
    running = await run(options.port);
  } catch (err) {
    // The preferred port was taken between the check and listen(): let the OS pick one.
    if ((err as NodeJS.ErrnoException)?.code === "EADDRINUSE" && options.port !== 0) {
      running = await run(0);
    } else {
      throw err;
    }
  }
  const actual = portOf(running) ?? (options.port || undefined);
  if (!actual) throw new Error("startServer() did not report which port it is listening on.");
  send({ type: "ready", port: actual, url: `http://127.0.0.1:${actual}` });
}

async function stop(code = 0): Promise<never> {
  if (!stopping) {
    stopping = true;
    try {
      await closeServer(running);
    } catch (err) {
      console.error("[openbot] error while stopping the server:", err);
    }
  }
  process.exit(code);
}

port.on("message", (event: Electron.MessageEvent) => {
  const msg = event.data as Incoming;
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "start") {
    start(msg.options, msg.serverModule).catch((err: unknown) => {
      const info = errorInfo(err);
      console.error("[openbot] the server could not start:", info.stack ?? info.message);
      send({ type: "error", ...info });
      setTimeout(() => process.exit(1), 50);
    });
  } else if (msg.type === "stop") {
    void stop(0);
  }
});

process.on("SIGTERM", () => void stop(0));
process.on("uncaughtException", (err) => {
  console.error("[openbot] uncaught exception in the server:", err);
  send({ type: "error", ...errorInfo(err) });
  setTimeout(() => process.exit(1), 50);
});
process.on("unhandledRejection", (reason) => {
  console.error("[openbot] unhandled rejection in the server:", reason);
});

send({ type: "hello" });
