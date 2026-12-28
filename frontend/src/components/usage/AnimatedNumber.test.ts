import assert from "node:assert/strict";
import test from "node:test";
import { classifyNumberTransition } from "./numberTransition.ts";

test("classifyNumberTransition returns none when formatted values are identical", () => {
  assert.deepEqual(classifyNumberTransition("12.4K", "12.4K", 12400, 12400), { kind: "none" });
});

test("classifyNumberTransition slides only changed digits upward when numeric value rises", () => {
  const plan = classifyNumberTransition("¥12.40", "¥18.90", 12.4, 18.9);
  assert.equal(plan.kind, "digits");
  if (plan.kind !== "digits") return;
  assert.equal(plan.dir, "up");
  assert.equal(plan.prefix, "¥");
  assert.equal(plan.suffix, "");
  assert.deepEqual(
    plan.slots.map((s) => s.changed),
    [false, true, false, true, false],
  );
  assert.equal(plan.slots[3]?.delayIndex, 0);
  assert.equal(plan.slots[1]?.delayIndex, 1);
  assert.equal(plan.maxDelayIndex, 1);
});

test("classifyNumberTransition slides downward when numeric value drops", () => {
  const plan = classifyNumberTransition("72.4%", "68.1%", 0.724, 0.681);
  assert.equal(plan.kind, "digits");
  if (plan.kind !== "digits") return;
  assert.equal(plan.dir, "down");
  assert.equal(plan.suffix, "%");
  assert.deepEqual(
    plan.slots.map((s) => s.changed),
    [true, true, false, true],
  );
});

test("classifyNumberTransition falls back to blur morph when compact unit, currency, or length changes", () => {
  assert.deepEqual(classifyNumberTransition("980", "12.4K", 980, 12400), {
    kind: "morph",
    dir: "up",
    prev: "980",
    next: "12.4K",
  });

  const currencyChange = classifyNumberTransition("¥12.40", "$1.86", 12.4, 12.4);
  assert.equal(currencyChange.kind, "morph");

  assert.deepEqual(classifyNumberTransition("—", "4.20K", null, 4200), {
    kind: "morph",
    dir: "up",
    prev: "—",
    next: "4.20K",
  });
});

test("classifyNumberTransition falls back to blur morph when separator positions differ", () => {
  assert.deepEqual(classifyNumberTransition("1,200", "12.00", 1200, 12), {
    kind: "morph",
    dir: "down",
    prev: "1,200",
    next: "12.00",
  });
});
