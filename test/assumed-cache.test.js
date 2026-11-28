"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  ASSUMED_CACHE_HIT,
  ASSUME_CACHE_MIN_TOKENS,
  needsAssumedCache,
  applyAssumedCacheSplit,
  rewriteCellAssumedCache,
  assumedCacheModelKeys,
} = require("../src/assumed-cache");

describe("assumed-cache", () => {
  it("skips small zero-hit rows", () => {
    assert.equal(
      needsAssumedCache({ inputOther: 1000, output: 10, inputCacheRead: 0, inputCacheCreation: 0, totalTokens: 1010 }),
      false
    );
  });

  it("flags zero-hit rows above 2M tokens", () => {
    const tokens = ASSUME_CACHE_MIN_TOKENS + 1;
    assert.equal(
      needsAssumedCache({
        inputOther: tokens,
        output: 0,
        inputCacheRead: 0,
        inputCacheCreation: 0,
        totalTokens: tokens,
      }),
      true
    );
  });

  it("does not flag rows that already report cache", () => {
    assert.equal(
      needsAssumedCache({
        inputOther: 1e6,
        output: 1e6,
        inputCacheRead: 10,
        inputCacheCreation: 0,
        totalTokens: 3e6,
      }),
      false
    );
  });

  it("splits input at ASSUMED_CACHE_HIT", () => {
    const inputOther = 10_000_000;
    const next = applyAssumedCacheSplit({
      inputOther,
      output: 100,
      inputCacheRead: 0,
      inputCacheCreation: 0,
      totalTokens: inputOther + 100,
    });
    assert.equal(next.inputCacheRead, Math.round(inputOther * ASSUMED_CACHE_HIT));
    assert.equal(next.inputOther + next.inputCacheRead, inputOther);
    assert.equal(next.output, 100);
    assert.equal(next.cacheAssumed, true);
  });

  it("rewrites store cells the same way", () => {
    const cell = rewriteCellAssumedCache({ i: 1_000_000, o: 50, cr: 0, cc: 0, tool: "dsh", model: "kimi-k3" });
    assert.equal(cell.cr, Math.round(1_000_000 * ASSUMED_CACHE_HIT));
    assert.equal(cell.i + cell.cr, 1_000_000);
    assert.equal(cell.cacheAssumed, true);
  });

  it("collects model keys that need assumption", () => {
    const keys = assumedCacheModelKeys([
      { tool: "dsh", model: "kimi-k3", i: 3_000_000, o: 10, cr: 0, cc: 0 },
      { tool: "kimi-code", model: "k3.1-pro", i: 100, o: 10, cr: 9_000_000, cc: 0 },
      { tool: "dsh", model: "tiny", i: 100, o: 1, cr: 0, cc: 0 },
    ]);
    assert.equal(keys.has("dsh\0kimi-k3"), true);
    assert.equal(keys.has("kimi-code\0k3.1-pro"), false);
    assert.equal(keys.has("dsh\0tiny"), false);
  });
});
