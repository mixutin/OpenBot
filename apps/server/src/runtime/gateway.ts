/**
 * A small HTTP listener that serves only the LLM proxy (/llm/*) to agent
 * containers. Used when the main server listens on loopback (individual
 * mode): containers can't reach the host's 127.0.0.1 on Linux, and the main
 * app only answers to localhost names there. Nothing else is served on it.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Logger } from "../lib/logger.js";

export type LlmHandler = (req: http.IncomingMessage, res: http.ServerResponse, path: string) => Promise<void>;

export class AgentGateway {
  private server: http.Server | null = null;
  private address: { host: string; port: number } | null = null;

  constructor(
    private readonly handler: LlmHandler,
    private readonly log: Logger,
  ) {}

  get listening(): { host: string; port: number } | null {
    return this.address;
  }

  /** Listen on host (random port). Calling again with the same host is a no-op. */
  async listen(host: string): Promise<{ host: string; port: number }> {
    if (this.address?.host === host) return this.address;
    await this.close();
    const server = http.createServer((req, res) => {
      const url = req.url ?? "/";
      if (!/^\/llm(\/|$)/.test(url)) {
        res.writeHead(404, { "content-type": "text/plain" }).end("Not found");
        return;
      }
      this.handler(req, res, url.replace(/^\/llm/, "") || "/").catch((err: Error) => {
        this.log.error("Agent gateway request failed:", err);
        if (!res.headersSent) res.writeHead(500).end();
        else res.destroy();
      });
    });
    server.requestTimeout = 0; // streamed responses can run for many minutes
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.unref();
    this.server = server;
    this.address = { host, port: (server.address() as AddressInfo).port };
    this.log.info(`Agent containers reach the LLM proxy on ${host}:${this.address.port}.`);
    return this.address;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.address = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
