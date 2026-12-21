import assert from "node:assert/strict";
import test from "node:test";
import { computeRequestSpeed, fmtBalance, isUnpriced, unpricedNote } from "./format.ts";

test("fmtBalance shows an amount in its own currency", () => {
  assert.equal(fmtBalance("CNY", 4.08), "¥4.08");
  assert.equal(fmtBalance("cny", 0), "¥0.00");
  assert.equal(fmtBalance("USD", 1234.5), "$1,234.50");
  // A currency without a symbol is named by its code instead of guessing one.
  assert.equal(fmtBalance("CHF", 12), "12.00 CHF");
  // A missing amount or currency still reads as a number.
  assert.equal(fmtBalance("", 3), "¥3.00");
  assert.equal(fmtBalance("USD", Number.NaN), "$0.00");
  assert.equal(fmtBalance("USD", null), "$0.00");
});

test("isUnpriced and unpricedNote distinguish full and partial unpriced aggregates", () => {
  assert.equal(isUnpriced({ requests: 1, unpricedRequests: 0 }), false);
  assert.equal(isUnpriced({ requests: 1 }), false);
  assert.equal(isUnpriced({ requests: 1, unpricedRequests: 1 }), true);
  assert.equal(isUnpriced({ requests: 5, unpricedRequests: 2 }), false);
  assert.equal(isUnpriced({ requests: 5, unpricedRequests: 5 }), true);
  assert.equal(unpricedNote(3), "另有 3 条请求未定价，未计入费用");
});

test("computeRequestSpeed filters short replies, micro-bursts, and >1000 tok/s outliers while keeping long-context decode", () => {
  assert.equal(computeRequestSpeed({ output: 500, latencyMs: 6000, firstTokenMs: 1000 }), 100);
  assert.equal(computeRequestSpeed({ output: 99, durationMs: 2000 }), null);
  assert.equal(computeRequestSpeed({ output: 200, durationMs: 200 }), null);
  // Long-context prefill (high TTFT%) with normal decode rate must be kept.
  assert.equal(
    Math.round(computeRequestSpeed({ output: 241, durationMs: 848, latencyMs: 5736, firstTokenMs: 4888 }) ?? 0),
    284,
  );
  // Buffered burst (> 1,000 tok/s) must still be excluded.
  assert.equal(
    computeRequestSpeed({ output: 3237, durationMs: 1793, latencyMs: 16371, firstTokenMs: 14578 }),
    null,
  );
  assert.equal(computeRequestSpeed({ output: 2500, durationMs: 1000 }), null);
});
