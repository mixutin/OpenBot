/**
 * A process running inside an agent's container through the Docker API
 * (exec with attached stdin/stdout), shaped like the SDK's SpawnedProcess.
 * Uses the API rather than the docker CLI so it also works where only the
 * Docker socket is available (e.g. a server running in a container).
 *
 * Environment values travel in the API request, never on a command line.
 * Ending a `docker exec` client does not stop the process inside, so the
 * process records its pid and kill() signals it with a second exec.
 */
import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, type Duplex } from "node:stream";
import type { SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type Docker from "dockerode";
import type { Logger } from "../lib/logger.js";

export interface ExecOptions {
  container: Docker.Container;
  /** Demultiplexes Docker's stdout/stderr frames (docker.modem.demuxStream). */
  demux: (stream: NodeJS.ReadableStream, stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream) => void;
  cmd: string[];
  env: Record<string, string>;
  user: string;
  workdir: string;
  signal?: AbortSignal;
  log: Logger;
}

const STDERR_TAIL_BYTES = 4096;

export class DockerExecProcess extends EventEmitter implements SpawnedProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  private code: number | null = null;
  private signalName: NodeJS.Signals | null = null;
  private wasKilled = false;
  private exited = false;
  private stream: Duplex | null = null;
  private readonly pidFile = `/tmp/openbot-exec-${randomBytes(8).toString("hex")}.pid`;
  private stderrTail = "";

  constructor(private readonly opts: ExecOptions) {
    super();
    this.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL_BYTES);
    });
    if (opts.signal?.aborted) queueMicrotask(() => this.kill("SIGTERM"));
    else opts.signal?.addEventListener("abort", () => this.kill("SIGTERM"), { once: true });
    void this.start();
  }

  get killed(): boolean {
    return this.wasKilled;
  }
  get exitCode(): number | null {
    return this.code;
  }
  get signalCode(): NodeJS.Signals | null {
    return this.signalName;
  }
  /** The last few KB the process wrote to stderr (for error messages). */
  get stderrText(): string {
    return this.stderrTail;
  }

  private async start(): Promise<void> {
    const { container, cmd, env, user, workdir } = this.opts;
    try {
      const exec = await container.exec({
        // Record the pid, then replace the shell with the command.
        Cmd: ["/bin/sh", "-c", 'echo $$ > "$0" && exec "$@"', this.pidFile, ...cmd],
        Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
        User: user,
        WorkingDir: workdir,
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
      });
      const stream = await exec.start({ hijack: true, stdin: true });
      this.stream = stream;
      this.opts.demux(stream, this.stdout, this.stderr);
      // Ending stdin half-closes the connection, which closes the process's stdin.
      this.stdin.pipe(stream);
      if (this.wasKilled) stream.destroy();

      let done = false;
      const finish = async () => {
        if (done) return;
        done = true;
        let code: number | null = null;
        for (let i = 0; i < 20; i++) {
          const info = await exec.inspect().catch(() => null);
          if (!info || !info.Running) {
            code = info?.ExitCode ?? null;
            break;
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        this.exit(code ?? (this.wasKilled ? null : 1), code === null && this.wasKilled ? "SIGTERM" : null);
      };
      stream.on("end", () => void finish());
      stream.on("close", () => void finish());
      stream.on("error", (err) => {
        if (!this.wasKilled) this.emit("error", err);
        void finish();
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.opts.log.warn(`Could not start a process in the agent's container: ${error.message}`);
      this.emit("error", error);
      this.exit(null, null);
    }
  }

  private exit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.code = code;
    this.signalName = signal;
    this.stdout.end();
    this.stderr.end();
    this.stdin.unpipe();
    // The process is gone and its output was read: drop our half of the connection too.
    this.stream?.destroy();
    // Let readers drain stdout before they hear about the exit.
    setImmediate(() => this.emit("exit", code, signal));
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    if (this.exited) return false;
    this.wasKilled = true;
    const sig = signal.replace(/^SIG/, "").replace(/[^A-Z0-9]/g, "") || "TERM";
    const { container, user } = this.opts;
    void container
      .exec({ Cmd: ["/bin/sh", "-c", `kill -${sig} "$(cat "$0")" 2>/dev/null; rm -f "$0"`, this.pidFile], User: user, AttachStdout: false, AttachStderr: false })
      .then((e) => e.start({ Detach: true }))
      // The detached start still answers with a stream; drain it so the connection closes.
      .then((res) => {
        res.on("error", () => undefined);
        res.on("end", () => res.destroy());
        res.resume();
        setTimeout(() => res.destroy(), 5000).unref();
      })
      .catch((err: Error) => this.opts.log.debug(`Could not signal a process in the container: ${err.message}`));
    // Give the process a moment to exit on its own, then drop the connection.
    setTimeout(() => this.stream?.destroy(), 3000).unref();
    return true;
  }
}
