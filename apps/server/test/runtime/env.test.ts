import assert from "node:assert/strict";
import { test } from "node:test";
import { containerProcessEnv, localProcessEnv, scrubEnv } from "../../src/runtime/env.js";

test("credentials, server settings and the host's Claude Code session never reach an agent", () => {
  const host = {
    PATH: "/usr/bin",
    HOME: "/home/me",
    ANTHROPIC_API_KEY: "sk-ant-host",
    ANTHROPIC_BASE_URL: "https://elsewhere",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth",
    CLAUDE_CODE_SESSION_ID: "host-session",
    CLAUDE_CODE_REMOTE: "true",
    CLAUDE_SESSION_INGRESS_TOKEN_FILE: "/run/token",
    CCR_PRELOAD_CLAUDE: "1",
    OPENBOT_DATA_DIR: "/data",
    CLAUDE_CODE_DISABLE_AUTOUPDATER: "1",
  };
  const out = scrubEnv(host);
  assert.deepEqual(Object.keys(out).sort(), ["CLAUDE_CODE_DISABLE_AUTOUPDATER", "HOME", "PATH"]);

  const local = localProcessEnv({ CLAUDE_CODE_ENTRYPOINT: "sdk-ts" }, { ANTHROPIC_AUTH_TOKEN: "run-token", ANTHROPIC_BASE_URL: "http://127.0.0.1:1/llm" }, [], host);
  assert.equal(local.ANTHROPIC_AUTH_TOKEN, "run-token");
  assert.equal(local.ANTHROPIC_BASE_URL, "http://127.0.0.1:1/llm");
  assert.equal(local.ANTHROPIC_API_KEY, undefined);
  assert.equal(local.CLAUDE_CODE_SESSION_ID, undefined);
  assert.equal(local.CLAUDE_CODE_ENTRYPOINT, "sdk-ts");

  const container = containerProcessEnv({ ...host, CLAUDE_CODE_ENTRYPOINT: "sdk-ts" }, { ANTHROPIC_AUTH_TOKEN: "run-token" });
  assert.deepEqual(Object.keys(container).sort(), ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_DISABLE_AUTOUPDATER", "CLAUDE_CODE_ENTRYPOINT"]);
});

test("values containing a known secret are dropped whatever their name", () => {
  const out = scrubEnv({ SOME_VAR: "prefix-sk-ant-real-key-123-suffix", OK: "fine" }, ["sk-ant-real-key-123"]);
  assert.deepEqual(out, { OK: "fine" });
});
