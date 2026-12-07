import assert from "node:assert/strict";
import { test } from "node:test";
import { ProxyTrust } from "../src/http/proxy-trust.js";
import { loadServerConfig } from "../src/lib/config.js";

test("enterprise trusts proxies on loopback and private networks, never agent containers", () => {
  assert.equal(loadServerConfig({ env: {}, overrides: { mode: "enterprise" } }).trustProxy, "auto");
  assert.equal(loadServerConfig({ env: {}, overrides: { mode: "individual" } }).trustProxy, false);
  assert.deepEqual(loadServerConfig({ env: { OPENBOT_TRUST_PROXY: "10.0.0.2, 10.0.1.0/24" }, overrides: { mode: "enterprise" } }).trustProxy, ["10.0.0.2", "10.0.1.0/24"]);
  assert.equal(loadServerConfig({ env: { OPENBOT_TRUST_PROXY: "true" }, overrides: { mode: "enterprise" } }).trustProxy, true);

  const trust = new ProxyTrust();
  assert.equal(trust.trusts("127.0.0.1"), true);
  assert.equal(trust.trusts("::1"), true);
  assert.equal(trust.trusts("10.0.0.2"), false, "private addresses wait until the agents' networks are known");
  trust.addAgentNetworks(["172.19.0.0/16"]);
  assert.equal(trust.trusts("10.0.0.2"), true);
  assert.equal(trust.trusts("::ffff:172.18.0.3"), true, "e.g. Caddy on the compose network");
  assert.equal(trust.trusts("172.19.0.7"), false, "an agent container");
  assert.equal(trust.trusts("::ffff:172.19.0.7"), false);
  assert.equal(trust.trusts("203.0.113.5"), false, "public addresses");
  assert.equal(trust.trusts("not an ip"), false);
});
