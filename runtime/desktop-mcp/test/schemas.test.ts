import { test } from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";
import {
  chunkText,
  normalizeHoldKeys,
  normalizeKeys,
  normalizeUrl,
  optionalPoint,
  shapes,
} from "../src/schemas.js";

const parse = <S extends z.ZodRawShape>(shape: S, value: unknown) => z.object(shape).safeParse(value);

test("key specs are normalized to xdotool names", () => {
  assert.deepEqual(normalizeKeys("ctrl+l"), ["ctrl+l"]);
  assert.deepEqual(normalizeKeys("Enter"), ["Return"]);
  assert.deepEqual(normalizeKeys("cmd+shift+T"), ["super+shift+T"]);
  assert.deepEqual(normalizeKeys("  Tab Tab  esc "), ["Tab", "Tab", "Escape"]);
  assert.deepEqual(normalizeKeys("ctrl+plus"), ["ctrl+plus"]);
  assert.deepEqual(normalizeKeys("+"), ["plus"]);
  assert.deepEqual(normalizeKeys("F5"), ["F5"]);
  assert.deepEqual(normalizeKeys("a"), ["a"]);
  assert.deepEqual(normalizeKeys("A"), ["A"]);
});

test("unsafe or malformed key specs are rejected", () => {
  assert.throws(() => normalizeKeys(""), /at least one key/);
  assert.throws(() => normalizeKeys("ctrl+"), /empty key/);
  assert.throws(() => normalizeKeys("ctrl+;rm"), /not a key name/);
  assert.throws(() => normalizeKeys("--window"), /not a key name/);
  assert.throws(() => normalizeKeys(Array(21).fill("a").join(" ")), /at most 20/);
});

test("hold keys become a list of modifiers", () => {
  assert.deepEqual(normalizeHoldKeys(undefined), []);
  assert.deepEqual(normalizeHoldKeys("ctrl"), ["ctrl"]);
  assert.deepEqual(normalizeHoldKeys("ctrl+shift"), ["ctrl", "shift"]);
  assert.deepEqual(normalizeHoldKeys("control shift"), ["ctrl", "shift"]);
  assert.throws(() => normalizeHoldKeys("ctrl+$"), /not a key name/);
});

test("URLs are validated", () => {
  assert.equal(normalizeUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(normalizeUrl("example.com"), "https://example.com/");
  assert.equal(normalizeUrl("localhost:3000"), "http://localhost:3000/");
  assert.equal(normalizeUrl("127.0.0.1:8080/app"), "http://127.0.0.1:8080/app");
  assert.equal(normalizeUrl("example.com:8443/x"), "https://example.com:8443/x");
  assert.equal(normalizeUrl("file:///home/agent/work/index.html"), "file:///home/agent/work/index.html");
  assert.throws(() => normalizeUrl("javascript:alert(1)"), /can't be opened/);
  assert.throws(() => normalizeUrl("   "), /Give a URL/);
  assert.throws(() => normalizeUrl("http://"), /not a valid URL/);
});

test("text is chunked by code points without splitting emoji", () => {
  const text = "a😀".repeat(150);
  const chunks = chunkText(text, 100);
  assert.equal(chunks.join(""), text);
  for (const chunk of chunks) {
    assert.ok(Array.from(chunk).length <= 100);
    assert.ok(!/[\uD800-\uDBFF]$/.test(chunk), "chunk ends with a lone high surrogate");
  }
  assert.deepEqual(chunkText(""), []);
});

test("x and y must be given together", () => {
  assert.equal(optionalPoint(undefined, undefined), undefined);
  assert.deepEqual(optionalPoint(1, 2), { x: 1, y: 2 });
  assert.throws(() => optionalPoint(1, undefined), /both x and y/);
});

test("tool input schemas validate and apply defaults", () => {
  const click = parse(shapes.click, { x: 10, y: 20 });
  assert.ok(click.success);
  assert.equal(click.data.button, "left");
  assert.equal(click.data.double, false);
  assert.equal(parse(shapes.click, { x: 10, y: 20, button: "back" }).success, false);
  assert.equal(parse(shapes.click, { x: "10", y: 20 }).success, false);
  assert.equal(parse(shapes.move, { x: Number.POSITIVE_INFINITY, y: 0 }).success, false);

  const drag = parse(shapes.drag, { from: { x: 1, y: 2 }, to: { x: 3, y: 4 } });
  assert.ok(drag.success);
  assert.equal(parse(shapes.drag, { from: { x: 1 }, to: { x: 3, y: 4 } }).success, false);

  assert.equal(parse(shapes.type, { text: "" }).success, false);
  assert.equal(parse(shapes.type, { text: "x".repeat(20_001) }).success, false);

  const key = parse(shapes.key, { keys: "ctrl+l" });
  assert.ok(key.success);
  assert.equal(key.data.repeat, 1);
  assert.equal(parse(shapes.key, { keys: "a", repeat: 0 }).success, false);

  const scroll = parse(shapes.scroll, { direction: "down" });
  assert.ok(scroll.success);
  assert.equal(scroll.data.amount, 3);
  assert.equal(parse(shapes.scroll, { direction: "sideways" }).success, false);
  assert.equal(parse(shapes.scroll, { direction: "up", amount: 51 }).success, false);

  assert.ok(parse(shapes.wait, { seconds: 1.5 }).success);
  assert.equal(parse(shapes.wait, { seconds: 61 }).success, false);
  assert.equal(parse(shapes.wait, { seconds: -1 }).success, false);

  assert.equal(parse(shapes.open_url, { url: "" }).success, false);
});
