/** Validates an organization server address by asking it for GET <url>/api/bootstrap. */
import { net } from "electron";

/** The fields of GET /api/bootstrap (Bootstrap in @openbot/shared) that the desktop app reads. */
interface Bootstrap {
  mode: "individual" | "enterprise";
  workspaceName: string;
  version: string;
}

export type ServerCheck =
  | { ok: true; url: string; workspaceName: string; version?: string }
  | { ok: false; error: string };

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Turns what the user typed into a base URL: adds https:// when no scheme is given,
 * drops query/hash and trailing slashes. Requires https, except for this computer
 * (http://localhost, for testing a server you run yourself).
 */
export function normalizeServerUrl(input: string): { url: string } | { error: string } {
  let text = input.trim();
  if (!text) return { error: "Enter your server's address." };
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { error: "That doesn't look like a web address." };
  }
  if (u.username || u.password) return { error: "Leave the user name and password out of the address." };
  const loopback = LOOPBACK.has(u.hostname);
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) {
    return { error: "The address must start with https://." };
  }
  const pathname = u.pathname.replace(/\/+$/, "");
  return { url: `${u.origin}${pathname}` };
}

export async function checkServer(input: string): Promise<ServerCheck> {
  const norm = normalizeServerUrl(input);
  if ("error" in norm) return { ok: false, error: norm.error };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await net.fetch(`${norm.url}/api/bootstrap`, {
      headers: { accept: "application/json" },
      signal: controller.signal,
      redirect: "follow",
      cache: "no-store",
    });
    if (!res.ok) {
      return { ok: false, error: `The server answered with an error (HTTP ${res.status}). Check the address.` };
    }
    let body: Partial<Bootstrap>;
    try {
      body = (await res.json()) as Partial<Bootstrap>;
    } catch {
      return { ok: false, error: "That address answered, but it isn't an OpenBot server." };
    }
    if (body.mode !== "enterprise" && body.mode !== "individual") {
      return { ok: false, error: "That address answered, but it isn't an OpenBot server." };
    }
    if (body.mode === "individual") {
      return { ok: false, error: "That OpenBot server runs in individual mode and doesn't accept other people." };
    }
    return {
      ok: true,
      url: norm.url,
      workspaceName: typeof body.workspaceName === "string" && body.workspaceName ? body.workspaceName : new URL(norm.url).host,
      ...(typeof body.version === "string" ? { version: body.version } : {}),
    };
  } catch (err) {
    const msg = (err as Error).message ?? String(err);
    if (controller.signal.aborted) return { ok: false, error: "The server didn't answer within 10 seconds." };
    if (/CERT|SSL|certificate/i.test(msg)) return { ok: false, error: "The server's security certificate isn't valid." };
    if (/NAME_NOT_RESOLVED/i.test(msg)) return { ok: false, error: "No server was found at that address." };
    if (/CONNECTION_|ADDRESS_UNREACHABLE|INTERNET_DISCONNECTED|UNSAFE_PORT|TIMED_OUT/i.test(msg)) {
      return { ok: false, error: "Couldn't connect to that server. Check the address and your connection." };
    }
    return { ok: false, error: `Couldn't reach the server: ${msg}` };
  } finally {
    clearTimeout(timer);
  }
}
