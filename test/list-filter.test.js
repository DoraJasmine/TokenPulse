const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { parseListParam, sqlIn, resolveDeviceScope, matchesList } = require("../src/list-filter");

describe("list-filter", () => {
  it("parseListParam treats all/empty as null", () => {
    assert.equal(parseListParam("all"), null);
    assert.equal(parseListParam(""), null);
    assert.equal(parseListParam(null), null);
  });

  it("parseListParam splits commas", () => {
    assert.deepEqual(parseListParam("a,b"), ["a", "b"]);
    assert.deepEqual(parseListParam(["a", "a", "b"]), ["a", "b"]);
  });

  it("sqlIn emits = or IN", () => {
    const where = [];
    const params = [];
    sqlIn("tool", ["codex"], where, params);
    assert.deepEqual(where, ["tool = ?"]);
    assert.deepEqual(params, ["codex"]);
    sqlIn("tool", ["a", "b"], where, params);
    assert.equal(where[1], "tool IN (?,?)");
    assert.deepEqual(params.slice(1), ["a", "b"]);
  });

  it("resolveDeviceScope covers local/peer/all/multi", () => {
    assert.deepEqual(resolveDeviceScope("all"), { includeLocal: true, peerDevice: "all" });
    assert.deepEqual(resolveDeviceScope("local"), { includeLocal: true, peerDevice: null });
    assert.deepEqual(resolveDeviceScope("box"), { includeLocal: false, peerDevice: "box" });
    assert.deepEqual(resolveDeviceScope("local,box"), { includeLocal: true, peerDevice: "box" });
    assert.ok(matchesList(["a", "b"], "a"));
    assert.equal(matchesList(["a"], "c"), false);
  });
});
