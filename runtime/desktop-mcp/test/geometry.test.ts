import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeGeometry,
  parseDisplayGeometry,
  parseMouseLocation,
  toScreen,
  toShot,
  wasClamped,
} from "../src/geometry.js";

test("a screen that already fits is not scaled", () => {
  const g = computeGeometry(1280, 800);
  assert.deepEqual(g, { screenWidth: 1280, screenHeight: 800, shotWidth: 1280, shotHeight: 800, scale: 1 });
  assert.deepEqual(toScreen({ x: 100, y: 200 }, g), { x: 100, y: 200 });
});

test("a large screen is scaled so the longest side is 1280", () => {
  const g = computeGeometry(2560, 1600);
  assert.equal(g.shotWidth, 1280);
  assert.equal(g.shotHeight, 800);
  assert.equal(g.scale, 0.5);
  assert.deepEqual(toScreen({ x: 640, y: 400 }, g), { x: 1280, y: 800 });
  assert.deepEqual(toShot({ x: 1280, y: 800 }, g), { x: 640, y: 400 });
});

test("portrait screens scale by height", () => {
  const g = computeGeometry(1080, 1920);
  assert.equal(g.shotHeight, 1280);
  assert.equal(g.shotWidth, 720);
  assert.ok(Math.max(g.shotWidth, g.shotHeight) <= 1280);
});

test("odd sizes keep the longest side within the limit", () => {
  for (const [w, h] of [[1920, 1080], [1366, 768], [3840, 2160], [1281, 1], [5000, 4999]] as const) {
    const g = computeGeometry(w, h);
    assert.ok(Math.max(g.shotWidth, g.shotHeight) <= 1280, `${w}x${h}`);
    assert.ok(g.shotWidth >= 1 && g.shotHeight >= 1);
    // Corners map to corners.
    assert.deepEqual(toScreen({ x: 0, y: 0 }, g), { x: 0, y: 0 });
    const far = toScreen({ x: g.shotWidth - 1, y: g.shotHeight - 1 }, g);
    assert.ok(far.x <= w - 1 && far.y <= h - 1);
    assert.ok(far.x >= w - 1 - Math.ceil(1 / g.scale) && far.y >= h - 1 - Math.ceil(1 / g.scale));
  }
});

test("a custom maximum side is honoured", () => {
  const g = computeGeometry(1920, 1080, 1024);
  assert.equal(g.shotWidth, 1024);
  assert.equal(g.shotHeight, 576);
});

test("out-of-range coordinates are clamped to the screen", () => {
  const g = computeGeometry(1920, 1080);
  assert.deepEqual(toScreen({ x: -50, y: -1 }, g), { x: 0, y: 0 });
  assert.deepEqual(toScreen({ x: 99999, y: 99999 }, g), { x: 1919, y: 1079 });
  assert.equal(wasClamped({ x: -1, y: 5 }, g), true);
  assert.equal(wasClamped({ x: g.shotWidth, y: 5 }, g), true);
  assert.equal(wasClamped({ x: g.shotWidth - 1, y: g.shotHeight - 1 }, g), false);
});

test("fractional coordinates are rounded", () => {
  const g = computeGeometry(1280, 800);
  assert.deepEqual(toScreen({ x: 10.4, y: 10.6 }, g), { x: 10, y: 11 });
});

test("round trip stays within one screenshot pixel", () => {
  const g = computeGeometry(1920, 1200);
  for (let x = 0; x < g.shotWidth; x += 37) {
    for (let y = 0; y < g.shotHeight; y += 41) {
      const back = toShot(toScreen({ x, y }, g), g);
      assert.ok(Math.abs(back.x - x) <= 1 && Math.abs(back.y - y) <= 1, `${x},${y} -> ${back.x},${back.y}`);
    }
  }
});

test("invalid sizes throw", () => {
  assert.throws(() => computeGeometry(0, 800), /Screen width/);
  assert.throws(() => computeGeometry(1280, Number.NaN), /Screen height/);
});

test("xdotool output is parsed", () => {
  assert.deepEqual(parseDisplayGeometry("1280 800\n"), { width: 1280, height: 800 });
  assert.throws(() => parseDisplayGeometry("Error"), /screen size/);
  assert.deepEqual(parseMouseLocation("X=12\nY=34\nSCREEN=0\nWINDOW=1234\n"), { x: 12, y: 34 });
  assert.throws(() => parseMouseLocation("nothing"), /mouse position/);
});
