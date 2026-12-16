import assert from "node:assert/strict";
import test from "node:test";
import { computeTokenComposition } from "./tokenComposition.ts";

test("computeTokenComposition returns exact 4-bucket order and true proportions", () => {
  const res = computeTokenComposition({
    inputCacheRead: 900,
    inputCacheCreation: 50,
    inputOther: 40,
    output: 10,
  });
  assert.equal(res.total, 1000);
  assert.deepEqual(
    res.segments.map((s) => s.key),
    ["cacheRead", "cacheWrite", "input", "output"],
  );
  assert.equal(res.segments[0]!.ratio, 0.9);
  assert.equal(res.segments[1]!.ratio, 0.05);
  assert.equal(res.segments[2]!.ratio, 0.04);
  assert.equal(res.segments[3]!.ratio, 0.01);
});

test("computeTokenComposition handles zero and non-finite inputs safely", () => {
  const zero = computeTokenComposition({
    inputCacheRead: 0,
    inputCacheCreation: 0,
    inputOther: 0,
    output: 0,
  });
  assert.equal(zero.total, 0);
  assert.ok(zero.segments.every((s) => s.ratio === 0));

  const bad = computeTokenComposition({
    inputCacheRead: -10,
    inputCacheCreation: Number.NaN,
    inputOther: 60,
    output: 40,
  });
  assert.equal(bad.total, 100);
  assert.equal(bad.segments[0]!.value, 0);
  assert.equal(bad.segments[1]!.value, 0);
  assert.equal(bad.segments[2]!.ratio, 0.6);
  assert.equal(bad.segments[3]!.ratio, 0.4);
});
