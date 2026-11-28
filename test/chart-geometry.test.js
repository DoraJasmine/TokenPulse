"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");

const load = () => import("../web/src/components/chart-geometry.mjs");

test("nearestIndex: 端点与刻度精确命中", async () => {
  const { nearestIndex } = await load();
  const xs = [44, 141.33, 238.67, 336, 433.33, 530.67, 628];
  assert.equal(nearestIndex(44, xs), 0);
  assert.equal(nearestIndex(628, xs), 6);
  assert.equal(nearestIndex(336, xs), 3);
  assert.equal(nearestIndex(530.67, xs), 5);
});

test("nearestIndex: 刻度之间吸附到最近点", async () => {
  const { nearestIndex } = await load();
  const xs = [44, 141.33, 238.67, 336, 433.33, 530.67, 628];
  assert.equal(nearestIndex(520, xs), 5);
  assert.equal(nearestIndex(540, xs), 5);
  assert.equal(nearestIndex(620, xs), 6);
});

test("nearestIndex: maxDist 限制越界误吸", async () => {
  const { nearestIndex, halfStep } = await load();
  const xs = [44, 141.33, 238.67, 336, 433.33, 530.67, 628];
  assert.equal(nearestIndex(0, xs), 0);
  assert.equal(nearestIndex(0, xs, halfStep(xs)), null);
  assert.equal(nearestIndex(530.67, xs, halfStep(xs)), 5);
});

test("nearestOnPolylines: 贴线命中，远离返回 null", async () => {
  const { nearestOnPolylines } = await load();
  const lines = [
    {
      key: "a",
      points: [
        { x: 0, y: 100, index: 0 },
        { x: 100, y: 100, index: 1 },
        { x: 200, y: 100, index: 2 },
      ],
    },
    {
      key: "b",
      points: [
        { x: 0, y: 20, index: 0 },
        { x: 100, y: 20, index: 1 },
        { x: 200, y: 20, index: 2 },
      ],
    },
  ];
  const hitA = nearestOnPolylines(50, 105, lines, 18);
  assert.equal(hitA.key, "a");
  assert.ok(hitA.index === 0 || hitA.index === 1);
  const hitB = nearestOnPolylines(50, 22, lines, 18);
  assert.equal(hitB.key, "b");
  assert.equal(nearestOnPolylines(50, 60, lines, 18), null);
});

test("distToSegment: 中点垂足", async () => {
  const { distToSegment } = await load();
  const { dist, t } = distToSegment(50, 10, 0, 0, 100, 0);
  assert.ok(Math.abs(dist - 10) < 1e-9);
  assert.ok(Math.abs(t - 0.5) < 1e-9);
});
