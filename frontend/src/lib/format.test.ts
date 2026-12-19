import assert from "node:assert/strict";
import test from "node:test";
import { fmtBalance } from "./format.ts";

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
