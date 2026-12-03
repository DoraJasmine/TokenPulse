const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../web/src/components/filter-selection.mjs");

describe("filter-selection", () => {
  it("empty value means all", async () => {
    const { isAllSelected } = await load();
    assert.equal(isAllSelected([], ["a", "b"]), true);
    assert.equal(isAllSelected(undefined, ["a"]), true);
  });

  it("every option selected is the same as all", async () => {
    const { isAllSelected } = await load();
    assert.equal(isAllSelected(["a", "b"], ["a", "b"]), true);
    assert.equal(isAllSelected(["b", "a"], ["a", "b"]), true);
    assert.equal(isAllSelected(["a"], ["a", "b"]), false);
  });

  it("toggling on adds, toggling off removes", async () => {
    const { toggleSelection } = await load();
    const opts = ["a", "b", "c"];
    assert.deepEqual(toggleSelection([], "a", opts), ["a"]);
    assert.deepEqual(toggleSelection(["a"], "b", opts), ["a", "b"]);
    assert.deepEqual(toggleSelection(["a", "b"], "a", opts), ["b"]);
  });

  it("removing the last selected option returns to all", async () => {
    const { toggleSelection } = await load();
    assert.deepEqual(toggleSelection(["a"], "a", ["a", "b"]), []);
  });

  it("selecting the last remaining option collapses to all", async () => {
    const { toggleSelection } = await load();
    assert.deepEqual(toggleSelection(["a", "b"], "c", ["a", "b", "c"]), []);
  });

  it("summary label reflects selection size", async () => {
    const { selectionSummary } = await load();
    const opts = [
      { value: "a", label: "Alpha" },
      { value: "b", label: "Beta" },
    ];
    assert.equal(selectionSummary([], opts, "全部工具"), "全部工具");
    assert.equal(selectionSummary(["b"], opts, "全部工具"), "Beta");
    assert.equal(selectionSummary(["a", "b"], opts, "全部工具"), "工具 · 2");
    assert.equal(selectionSummary(["a", "b"], opts, "All tools"), "tools · 2");
  });
});
