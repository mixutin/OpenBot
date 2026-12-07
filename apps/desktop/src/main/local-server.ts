/**
 * Runs the OpenBot server for individual mode in an Electron utilityProcess
 * (see docs/research/local-mode.md): crashes and synchronous SQLite work stay out
 * of the UI process, and no native modules or ELECTRON_RUN_AS_NODE are needed.
 *
 * Protocol over the utilityProcess message port (see src/server-entry/index.mts):
 *   child -> main  { type: "hello" }                       entry loaded, waiting for options
 *   main  -> child { type: "start", options }               startServer(options)
 *   child -> main  { type: "ready", port, url? }            listening on 127.0.0.1:port
 *   child -> main  { type: "error", message, code? }        startServer threw (child exits 1 next)
 *   main  -> child { type: "stop" }                         close and exit 0
 */
import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { app, utilityProcess, type UtilityProcess } from "electron";
import { LogFile, log } from "./log";
import { dataDir, paths, webDir } from "./paths";
import { getSettings, updateSettings } from "./settings";
import { shellEnv } from "./shell-env";

export interface ServerReady {
  port: number;
  origin: string;
  /** One-time sign-in URL for this server start: /api/auth/local?token=... */
  signInUrl: string;
}

export interface ServerFailure {
  message: string;
  details: string;
  logFile: string;
}

type ChildMessage =
  | { type: "hello" }
  | { type: "ready"; port: number; url?: string }
  | { type: "error"; message: string; code?: string; stack?: string }
  | { type: "stopped" };

const START_TIMEOUT_MS = 90_000;
const STOP_TIMEOUT_MS = 6_000;
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
const CRASH_WINDOW_MS = 5 * 60_000;
const MAX_CRASHES_IN_WINDOW = 5;
const MAX_FAILED_FIRST_STARTS = 3;

export declare interface LocalServer {
  on(event: "ready", listener: (info: ServerReady) => void): this;
  on(event: "restarting", listener: (info: { delayMs: number; reason: string }) => void): this;
  on(event: "failed", listener: (info: ServerFailure) => void): this;
}

export class LocalServer extends EventEmitter {
  private child: UtilityProcess | null = null;
  private state: "idle" | "starting" | "ready" | "stopping" | "failed" = "idle";
  private token = "";
  private port: number | undefined;
  private everReady = false;
  private failedStarts = 0;
  private crashes: number[] = [];
  private lastError: string | undefined;
  private tail: string[] = [];
  private startTimer: NodeJS.Timeout | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  private stopWaiters: (() => void)[] = [];
  private readonly output = new LogFile("server.log");
  private current: ServerReady | undefined;

  get ready(): ServerReady | undefined {
    return this.state === "ready" ? this.current : undefined;
  }

  get origin(): string | undefined {
    return this.port ? `http://127.0.0.1:${this.port}` : undefined;
  }

  get logFile(): string {
    return this.output.file;
  }

  /** Start (or restart after a failure). No-op while already starting or running. */
  start(): void {
    if (this.state === "starting" || this.state === "ready") return;
    clearTimeout(this.restartTimer);
    this.failedStarts = 0;
    this.crashes = [];
    this.lastError = undefined;
    void this.spawn();
  }

  /** Fresh sign-in URL for the running server (the launch token may be single-use). */
  async restart(): Promise<void> {
    await this.stop();
    this.start();
  }

  private async spawn(): Promise<void> {
    this.state = "starting";
    this.current = undefined;
    this.token = crypto.randomBytes(32).toString("base64url");
    const web = webDir();
    if (!web) {
      this.fail(
        "The OpenBot web app is missing from this installation",
        "Reinstall OpenBot. If you are running from source, build the web app first (npm run build).",
      );
      return;
    }
    fs.mkdirSync(dataDir(), { recursive: true });
    const preferred = this.port ?? getSettings().localPort;
    const port = preferred && (await isPortFree(preferred)) ? preferred : 0;
    const env = await shellEnv();
    if (this.state !== "starting") return; // stopped while we were preparing

    this.output.line("info", `starting server (OpenBot ${app.getVersion()}, Electron ${process.versions.electron})`);
    let child: UtilityProcess;
    try {
      child = utilityProcess.fork(paths.serverEntry, [], {
        serviceName: "OpenBot Server",
        stdio: "pipe",
        cwd: dataDir(),
        env: {
          ...env,
          OPENBOT_DESKTOP: "1",
          OPENBOT_DESKTOP_VERSION: app.getVersion(),
        },
      });
    } catch (err) {
      this.fail("OpenBot couldn't start its local server", String(err));
      return;
    }
    this.child = child;
    child.stdout?.on("data", (d: Buffer) => this.onOutput(d));
    child.stderr?.on("data", (d: Buffer) => this.onOutput(d));
    child.on("message", (msg: ChildMessage) => this.onMessage(child, msg, port, web));
    child.on("exit", (code) => this.onExit(child, code));
    child.on("error", (type, location) => {
      this.lastError = `${type} at ${location}`;
    });
    clearTimeout(this.startTimer);
    this.startTimer = setTimeout(() => {
      if (this.child === child && this.state === "starting") {
        this.lastError = `The server did not start within ${START_TIMEOUT_MS / 1000} seconds.`;
        child.kill();
      }
    }, START_TIMEOUT_MS);
  }

  private onMessage(child: UtilityProcess, msg: ChildMessage, port: number, web: string): void {
    if (this.child !== child || !msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "hello":
        child.postMessage({
          type: "start",
          options: {
            mode: "individual",
            host: "127.0.0.1",
            port,
            dataDir: dataDir(),
            webDir: web,
            launchToken: this.token,
          },
          // Development only: run a different server build (e.g. a stub) instead of @openbot/server.
          ...(!app.isPackaged && process.env.OPENBOT_DESKTOP_SERVER_MODULE
            ? { serverModule: process.env.OPENBOT_DESKTOP_SERVER_MODULE }
            : {}),
        });
        break;
      case "ready": {
        clearTimeout(this.startTimer);
        this.state = "ready";
        this.everReady = true;
        this.failedStarts = 0;
        this.port = msg.port;
        if (getSettings().localPort !== msg.port) updateSettings({ localPort: msg.port });
        const origin = `http://127.0.0.1:${msg.port}`;
        this.current = {
          port: msg.port,
          origin,
          signInUrl: `${origin}/api/auth/local?token=${encodeURIComponent(this.token)}`,
        };
        log.info(`local server ready on ${origin}`);
        this.emit("ready", this.current);
        break;
      }
      case "error":
        this.lastError = msg.message;
        this.output.line("error", msg.stack ?? msg.message);
        break;
      default:
        break;
    }
  }

  private onOutput(chunk: Buffer): void {
    const text = chunk.toString("utf8");
    this.output.write(text);
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      this.tail.push(line);
      if (this.tail.length > 60) this.tail.shift();
    }
  }

  private onExit(child: UtilityProcess, code: number): void {
    if (this.child !== child) return;
    this.child = null;
    clearTimeout(this.startTimer);
    this.output.line("info", `server exited with code ${code}`);
    if (this.state === "stopping" || this.state === "idle") {
      this.state = "idle";
      this.stopWaiters.splice(0).forEach((fn) => fn());
      return;
    }
    const wasReady = this.state === "ready";
    const reason = this.lastError ?? `The server stopped unexpectedly (exit code ${code}).`;
    log.warn(`local server exited (code ${code}, ready=${wasReady}): ${reason}`);

    const now = Date.now();
    this.crashes = this.crashes.filter((t) => now - t < CRASH_WINDOW_MS);
    this.crashes.push(now);
    if (!wasReady) this.failedStarts += 1;

    const tooManyCrashes = this.crashes.length > MAX_CRASHES_IN_WINDOW;
    const cannotStart = !this.everReady && this.failedStarts >= MAX_FAILED_FIRST_STARTS;
    if (tooManyCrashes || cannotStart) {
      this.fail(
        cannotStart ? "OpenBot couldn't start its local server" : "OpenBot's local server keeps stopping",
        reason,
      );
      return;
    }
    const delayMs = BACKOFF_MS[Math.min(this.crashes.length - 1, BACKOFF_MS.length - 1)] ?? 30_000;
    this.state = "starting";
    this.emit("restarting", { delayMs, reason });
    this.restartTimer = setTimeout(() => {
      this.lastError = undefined;
      void this.spawn();
    }, delayMs);
  }

  private fail(message: string, reason: string): void {
    this.state = "failed";
    const details = [reason, "", ...this.tail.slice(-25)].join("\n").trim();
    log.error(`${message} ${reason}`);
    this.emit("failed", { message, details, logFile: this.output.file });
  }

  /** Ask the server to close cleanly; kill it if it does not exit in time. */
  stop(): Promise<void> {
    clearTimeout(this.restartTimer);
    clearTimeout(this.startTimer);
    const child = this.child;
    if (!child) {
      this.state = "idle";
      return Promise.resolve();
    }
    this.state = "stopping";
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(killTimer);
        clearTimeout(giveUp);
        resolve();
      };
      this.stopWaiters.push(done);
      const killTimer = setTimeout(() => {
        log.warn("local server did not stop in time; killing it");
        child.kill();
      }, STOP_TIMEOUT_MS);
      const giveUp = setTimeout(() => {
        this.child = null;
        this.state = "idle";
        this.stopWaiters.splice(0).forEach((fn) => fn());
      }, STOP_TIMEOUT_MS + 3_000);
      try {
        child.postMessage({ type: "stop" });
      } catch {
        child.kill();
      }
    });
  }

  dispose(): void {
    this.output.close();
  }
}

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once("error", () => resolve(false));
    srv.listen({ host: "127.0.0.1", port, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}
