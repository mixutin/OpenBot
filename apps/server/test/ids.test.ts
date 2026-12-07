import assert from "node:assert/strict";
import { test } from "node:test";
import { ID_PATTERN, idTime, newId } from "../src/lib/ids.js";

test("ids are 26 chars, unique and strictly increasing", () => {
  const ids = Array.from({ length: 20_000 }, () => newId());
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.match(id, ID_PATTERN);
  for (let i = 1; i < ids.length; i++) assert.ok(ids[i - 1]! < ids[i]!, `${ids[i - 1]} < ${ids[i]}`);
});

test("ids sort by time and stay monotonic when the clock goes back", () => {
  const a = newId(Date.parse("2030-01-01T00:00:00Z"));
  const b = newId(Date.parse("2030-01-01T00:00:00Z"));
  const c = newId(Date.parse("2029-01-01T00:00:00Z"));
  assert.ok(a < b && b < c);
  assert.equal(idTime(a), Date.parse("2030-01-01T00:00:00Z"));
  const later = newId(Date.parse("2031-06-01T00:00:00Z"));
  assert.ok(c < later);
});
