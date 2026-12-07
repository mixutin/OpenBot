/** Test helpers: a throwaway server per test file, and an inject wrapper with auth + CSRF. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hashPassword } from "../src/auth/crypto.js";
import { SESSION_COOKIE } from "../src/auth/sessions.js";
import { startServer, type RunningServer, type StartServerOptions } from "../src/index.js";
import { Logger } from "../src/lib/logger.js";
import type { Role } from "@openbot/shared";

export interface TestServer extends RunningServer {
  dataDir: string;
  /** Inject a request. Adds the CSRF header and the given session cookie. */
  api(method: string, url: string, opts?: { body?: unknown; cookie?: string; headers?: Record<string, string> }): Promise<ApiResponse>;
  /** Create a person and return their session cookie value. */
  addUser(opts?: { email?: string; name?: string; role?: Role; password?: string; handle?: string }): Promise<{ id: string; cookie: string; handle: string }>;
  cleanup(): Promise<void>;
}

export interface ApiResponse {
  status: number;
  body: any;
  headers: Record<string, string | string[] | number | undefined>;
  cookies: { name: string; value: string; [k: string]: unknown }[];
}

let userCounter = 0;

export async function startTestServer(opts: StartServerOptions & { mode?: "individual" | "enterprise" } = {}): Promise<TestServer> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-test-"));
  const server = await startServer({
    listen: false,
    env: {},
    log: new Logger((process.env.OPENBOT_TEST_LOG as "debug" | undefined) ?? "silent"),
    ...opts,
    // webDir points at an empty folder so tests behave the same whether or not apps/web is built.
    config: { mode: opts.mode ?? "enterprise", dataDir, webDir: dataDir, host: "127.0.0.1", port: 0, ...opts.config, logLevel: (process.env.OPENBOT_TEST_LOG as "debug" | undefined) ?? "silent" },
  });
  const test = server as TestServer;
  test.dataDir = dataDir;
  test.api = async (method, url, o = {}) => {
    const res = await server.app.inject({
      method: method as "GET",
      url,
      headers: {
        host: "127.0.0.1",
        "x-requested-with": "openbot",
        ...(o.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(o.cookie ? { cookie: `${SESSION_COOKIE}=${o.cookie}` } : {}),
        ...o.headers,
      },
      payload: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    let body: unknown = res.body;
    try {
      body = res.json();
    } catch {
      /* not JSON */
    }
    return { status: res.statusCode, body, headers: res.headers, cookies: res.cookies as ApiResponse["cookies"] };
  };
  test.addUser = async (u = {}) => {
    const n = ++userCounter;
    const passwordHash = u.password ? await hashPassword(u.password) : "scrypt$unusable";
    const row = server.context.users.create({
      email: u.email ?? `person${n}@example.com`,
      name: u.name ?? `Person ${n}`,
      handle: u.handle,
      passwordHash,
      role: u.role ?? "member",
    });
    return { id: row.id, cookie: server.context.sessions.create(row.id), handle: row.handle };
  };
  test.cleanup = async () => {
    await server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  };
  return test;
}

export function sessionCookie(res: ApiResponse): string | undefined {
  return res.cookies.find((c) => c.name === SESSION_COOKIE)?.value;
}
