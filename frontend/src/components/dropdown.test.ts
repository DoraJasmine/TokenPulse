import assert from "node:assert/strict";
import test from "node:test";
import { activeOption, coversOptions, dropdownPosition, dropdownSpace, toggleOption } from "./dropdown.ts";

const ids = new Set(["a", "b", "c"]);

test("should distinguish stale IDs from all when counts are equal", () => {
  assert.equal(coversOptions(ids, new Set(["a", "b", "stale"])), false);
  assert.equal(coversOptions(ids, new Set(["a", "b", "c", "stale"])), true);
  assert.equal(coversOptions(ids, new Set()), true);
  assert.equal(coversOptions(new Set(), new Set(["stale"])), false);
});

test("should normalize to all only when the last missing option is added", () => {
  const selected = new Set(["a", "stale"]);
  assert.deepEqual(toggleOption(ids, selected, "b"), ["a", "b"]);
  assert.deepEqual(toggleOption(ids, new Set(["a", "b", "stale"]), "c"), []);
  assert.deepEqual(toggleOption(ids, selected, "a"), []);
});

test("should fall back to the first option only when no placeholder is supplied", () => {
  const options = [{ value: "a" }, { value: "b" }];
  assert.equal(activeOption(options, "b"), options[1]);
  assert.equal(activeOption(options, "gone"), options[0]);
  assert.equal(activeOption(options, "gone", "Choose"), undefined);
  assert.equal(activeOption([], "gone"), undefined);
});

const bounds = { left: 120, right: 600, top: 60, bottom: 500 };
const trigger = { left: 430, right: 580, top: 430, bottom: 458 };

test("should slide left and flip up when the lower right corner is crowded", () => {
  const space = dropdownSpace(trigger, bounds);
  assert.equal(space.minWidth, 150);
  assert.deepEqual(dropdownPosition(space, 240, 200, trigger.left), {
    left: 352, upward: true, maxHeight: 358,
  });
});

test("should clamp to a narrow container when even the trigger is wider", () => {
  const space = dropdownSpace(trigger, { ...bounds, left: 460 });
  assert.equal(space.available, 124);
  assert.equal(space.minWidth, 124);
  assert.equal(dropdownPosition(space, 124, 20, 430).left, 468);
});

test("should stay below when a short menu fits or neither side fits and below is larger", () => {
  assert.equal(dropdownPosition(dropdownSpace(trigger, bounds), 150, 30, 430).upward, false);
  const space = dropdownSpace({ ...trigger, top: 200, bottom: 228 }, bounds);
  assert.deepEqual(dropdownPosition(space, 150, 320, 430), {
    left: 430, upward: false, maxHeight: 260,
  });
});
