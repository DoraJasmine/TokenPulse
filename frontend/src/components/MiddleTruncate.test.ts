import assert from "node:assert/strict";
import test from "node:test";
import { middleTruncateText } from "./truncateMiddle.ts";

test("middleTruncateText preserves short strings without truncation", () => {
  assert.deepEqual(middleTruncateText("~/.cc-switch/cc-switch.db", 40), {
    display: "~/.cc-switch/cc-switch.db",
    truncated: false,
  });
});

test("middleTruncateText keeps leading and trailing segments for shared-prefix paths", () => {
  const a = "C:\\Users\\developer\\AppData\\Roaming\\TokenPulse\\profiles\\work-account-a.json";
  const b = "C:\\Users\\developer\\AppData\\Roaming\\TokenPulse\\profiles\\work-account-b.json";
  const resA = middleTruncateText(a, 40);
  const resB = middleTruncateText(b, 40);
  assert.equal(resA.truncated, true);
  assert.equal(Array.from(resA.display).length, 40);
  assert.ok(resA.display.startsWith("C:\\Users\\"));
  assert.ok(resA.display.endsWith("work-account-a.json"));
  assert.notEqual(resA.display, resB.display);
});
