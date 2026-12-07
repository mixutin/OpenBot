import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hashPassword, safeEqual, verifyPassword } from "../src/auth/crypto.js";
import { loadOrCreateSecret, SecretBox } from "../src/lib/secret.js";

test("password hashing verifies the right password only", async () => {
  const hash = await hashPassword("correct horse battery");
  assert.match(hash, /^scrypt\$32768\$8\$1\$/);
  assert.equal(await verifyPassword("correct horse battery", hash), true);
  assert.equal(await verifyPassword("correct horse batterY", hash), false);
  assert.equal(await verifyPassword("anything", "garbage"), false);
  assert.notEqual(await hashPassword("correct horse battery"), hash, "salted");
});

test("safeEqual compares strings", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
});

test("server secret is created once with owner-only permissions and encrypts round trip", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openbot-secret-"));
  try {
    const key = loadOrCreateSecret(dir);
    assert.equal(key.length, 32);
    assert.deepEqual(loadOrCreateSecret(dir), key);
    if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "secret.key")).mode & 0o777, 0o600);
    const box = new SecretBox(key);
    const sealed = box.encrypt("sk-ant-secret");
    assert.notEqual(sealed, "sk-ant-secret");
    assert.equal(box.decrypt(sealed), "sk-ant-secret");
    assert.throws(() => box.derive("other").decrypt(sealed));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
