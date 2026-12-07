/**
 * A server with only the core routes and the phone module (no runtimes,
 * agents module or connectors), a fake agent runner and a fake Twilio API.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Role } from "@openbot/shared";
import type { FastifyInstance } from "fastify";
import type { AgentRunner, ExternalRequest, ExternalResult } from "../../src/agents/contracts.js";
import { SESSION_COOKIE } from "../../src/auth/sessions.js";
import { createContext, type ServerContext } from "../../src/context.js";
import { buildApp } from "../../src/http/app.js";
import { loadServerConfig } from "../../src/lib/config.js";
import { Logger } from "../../src/lib/logger.js";
import { createPhoneExtension } from "../../src/phone/index.js";
import type { PhoneServiceImpl } from "../../src/phone/service.js";
import { twilioSignature } from "../../src/phone/provider.js";

export const PUBLIC_URL = "https://openbot.example.com";
export const AUTH_TOKEN = "test-auth-token-0123456789";
export const FROM_NUMBER = "+358401111111";

export interface FetchCall {
  url: string;
  init: RequestInit;
  form: URLSearchParams;
}

export class FakeRunner implements AgentRunner {
  requests: ExternalRequest[] = [];
  /** Decides each reply; default: say "OK." */
  reply: (req: ExternalRequest) => Promise<ExternalResult> = async (req) => {
    req.onDelta?.("OK.");
    return { text: "OK." };
  };
  runExternal(req: ExternalRequest): Promise<ExternalResult> {
    this.requests.push(req);
    return this.reply(req);
  }
  stopAgent(): void {}
  activeRuns(): number {
    return 0;
  }
}

export interface PhoneTestServer {
  ctx: ServerContext;
  app: FastifyInstance;
  phone: PhoneServiceImpl;
  runner: FakeRunner;
  url: string;
  fetchCalls: FetchCall[];
  /** What the fake Twilio API answers. */
  twilioResponse: { status: number; body: unknown };
  api(method: string, url: string, opts?: { body?: unknown; cookie?: string }): Promise<{ status: number; body: any }>;
  /** POST a provider webhook, signed like Twilio does unless a signature is given. */
  webhook(pathAndQuery: string, params: Record<string, string>, signature?: string): Promise<{ status: number; body: string; type: string }>;
  addUser(opts?: { name?: string; role?: Role; phone?: string }): { id: string; cookie: string };
  configureTwilio(): void;
  close(): Promise<void>;
}

let counter = 0;

export async function startPhoneServer(opts: { publicUrl?: string | null } = {}): Promise<PhoneTestServer> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-phone-test-"));
  const publicUrl = opts.publicUrl === undefined ? PUBLIC_URL : (opts.publicUrl ?? undefined);
  const config = loadServerConfig({
    env: {},
    overrides: { mode: "enterprise", dataDir, host: "127.0.0.1", port: 0, logLevel: "silent", ...(publicUrl ? { publicUrl } : {}) },
  });
  const ctx = createContext({ config, log: new Logger("silent") });
  const runner = new FakeRunner();
  ctx.runner = runner;
  const fetchCalls: FetchCall[] = [];
  const server = {} as PhoneTestServer;
  server.twilioResponse = { status: 201, body: { sid: "CA0000000000000000000000000000test", status: "queued" } };
  const fakeFetch = async (url: string, init: RequestInit = {}) => {
    fetchCalls.push({ url, init, form: new URLSearchParams(String(init.body ?? "")) });
    return new Response(JSON.stringify(server.twilioResponse.body), { status: server.twilioResponse.status, headers: { "content-type": "application/json" } });
  };

  const app = await buildApp(ctx);
  await createPhoneExtension({ fetch: fakeFetch, endDelayMs: () => 10, reconnectGraceMs: 10 })(ctx, app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  ctx.port = typeof address === "object" && address ? address.port : 0;

  Object.assign(server, {
    ctx,
    app,
    phone: ctx.phoneService!,
    runner,
    url: `http://127.0.0.1:${ctx.port}`,
    fetchCalls,
  });
  server.api = async (method, url, o = {}) => {
    const res = await app.inject({
      method: method as "GET",
      url,
      headers: {
        host: "127.0.0.1",
        "x-requested-with": "openbot",
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(o.cookie ? { cookie: `${SESSION_COOKIE}=${o.cookie}` } : {}),
      },
      payload: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    let body: unknown = res.body;
    try {
      body = res.json();
    } catch {
      /* not JSON */
    }
    return { status: res.statusCode, body };
  };
  server.webhook = async (pathAndQuery, params, signature) => {
    const res = await app.inject({
      method: "POST",
      url: pathAndQuery,
      headers: {
        host: "openbot.example.com",
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": signature ?? twilioSignature(AUTH_TOKEN, PUBLIC_URL + pathAndQuery, params),
      },
      payload: new URLSearchParams(params).toString(),
    });
    return { status: res.statusCode, body: res.body, type: String(res.headers["content-type"] ?? "") };
  };
  server.addUser = (u = {}) => {
    const n = ++counter;
    const row = ctx.users.create({ email: `phone${n}@example.com`, name: u.name ?? `Person ${n}`, passwordHash: "scrypt$unusable", role: u.role ?? "member" });
    if (u.phone) ctx.users.update(row.id, { phone: u.phone });
    return { id: row.id, cookie: ctx.sessions.create(row.id) };
  };
  server.configureTwilio = () => {
    ctx.settings.update({ phone: { provider: "twilio", number: FROM_NUMBER, accountSid: "ACtest", authToken: AUTH_TOKEN } });
  };
  server.close = async () => {
    ctx.hub.close();
    await ctx.runCloseHandlers();
    await app.close();
    ctx.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return server;
}

/** Undo XML escaping of an attribute value. */
export function unescapeXml(text: string): string {
  return text.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

export function attribute(xml: string, element: string, name: string): string | undefined {
  const el = new RegExp(`<${element}\\b[^>]*>`).exec(xml)?.[0];
  const m = el && new RegExp(`\\s${name}="([^"]*)"`).exec(el);
  return m ? unescapeXml(m[1]!) : undefined;
}

export const waitFor = async (check: () => boolean, ms = 2000): Promise<void> => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
};
