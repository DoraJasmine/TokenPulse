import assert from "node:assert/strict";
import test from "node:test";
import { hasQuotaIdentity } from "./quotaIdentity.ts";

test("anonymous CLI and default quota keys cannot join devices", () => {
  for (const key of ["", "antigravity:cli", "antigravity:cli:0123456789abcdef", "antigravity:default", "kimi:default", "openai:default"]) {
    assert.equal(hasQuotaIdentity(key), false);
  }
  assert.equal(hasQuotaIdentity("antigravity:0123456789abcdef"), true);
});
